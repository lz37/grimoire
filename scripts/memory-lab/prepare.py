import hashlib
import os
import stat
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path


CODE = Path(__file__).resolve().parent
VERSION = "1.3.0"
RELEASE = "937886199e0e3443f41f4d8180a16b12cc95c547"
WHEEL_SHA256 = "82232942f3819e5f9b685aa10be18358d1eb2b885457f703d768842b0d792448"
VENV = f"hindsight-{VERSION}"
MODELS = tomllib.loads((CODE / "models.toml").read_text())["model"]
PYTHON = Path(VENV) / "bin/python"


class LabError(Exception):
    pass


def private_directory(path, *, permit_read=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    forbidden = 0o022 if permit_read else 0o077
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & forbidden:
        raise LabError(f"not a private lab directory (owned by you, no symlink): {path}")
    return True


def asset_directory(root, *, create=False):
    assets = root / "assets"
    if create:
        assets.mkdir(mode=0o700, exist_ok=True)
    if not private_directory(assets):
        return assets
    dirs = {assets / VENV, assets / "uv-cache", assets / "models"}
    for artifact, _, _ in artifacts(assets / "models"):
        for ancestor in artifact.parents:
            if ancestor == assets:
                break
            dirs.add(ancestor)
    for directory in sorted(dirs):
        private_directory(directory, permit_read=True)
    return assets


def artifacts(models):
    for model in MODELS:
        for row in model["files"]:
            yield models / model["name"] / row["path"], model, row


def has_size(path, size):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size == size


def need_assets(assets, models):
    missing = []
    if not (assets / PYTHON).is_file() or not (assets / VENV / "requirements.txt").is_file():
        missing.append(str(assets / VENV))
    missing.extend(str(path) for path, _, row in artifacts(models) if not has_size(path, row["size"]))
    if missing:
        raise LabError("missing or incomplete assets; run memory-lab prepare before entering:\n  " + "\n  ".join(missing))


def matches(path, row):
    if not has_size(path, row["size"]):
        return False
    with path.open("rb") as file:
        if "sha256" in row:
            return hashlib.file_digest(file, "sha256").hexdigest() == row["sha256"]
        # Hugging Face reports the immutable Git object ID for non-LFS files.
        digest = hashlib.sha1(f'blob {row["size"]}\0'.encode(), usedforsecurity=False)
        digest.update(file.read())
        return digest.hexdigest() == row["blob"]


def fetch(url, path, env):
    subprocess.run(
        ["curl", "-qfsSL", "--proto", "=https", "--proto-redir", "=https", "--output", path, url],
        env=env,
        check=True,
    )


def prepare_python(assets, env):
    target = assets / VENV
    if (assets / PYTHON).is_file() and (target / "requirements.txt").is_file():
        return
    with tempfile.TemporaryDirectory(prefix="release-", dir=assets) as temp:
        source = Path(temp)
        base = f"https://raw.githubusercontent.com/hindsightai/hindsight/{RELEASE}/"
        fetch(base + "uv.lock", source / "uv.lock", env)
        # Export one member of the upstream lock without installing it from source.
        (source / "pyproject.toml").write_text('[tool.uv.workspace]\nmembers = ["hindsight-api-slim"]\n')
        manifest = source / "hindsight-api-slim/pyproject.toml"
        manifest.parent.mkdir()
        fetch(base + "hindsight-api-slim/pyproject.toml", manifest, env)
        reqs = source / "requirements.txt"
        uv = ["uv", "--no-config", "--no-python-downloads"]
        with reqs.open("w") as output:
            subprocess.run(
                [*uv, "export", "--frozen", "--offline", "--package", "hindsight-api-slim", "--extra",
                 "local-onnx", "--no-dev", "--no-emit-workspace", "--no-header"],
                cwd=source, env=env, check=True, stdout=output,
            )
            output.write(f"\nhindsight-api-slim[local-onnx]=={VERSION} --hash=sha256:{WHEEL_SHA256}\n")
        venv = source / VENV
        subprocess.run([*uv, "venv", "--python", sys.executable, venv], cwd=assets, env=env, check=True)
        subprocess.run(
            [*uv, "pip", "sync", "--python", venv / "bin/python", "--require-hashes",
             "--no-build", "--default-index", "https://pypi.org/simple", reqs],
            cwd=assets, env=env, check=True,
        )
        reqs.rename(venv / "requirements.txt")
        venv.rename(target)


def prepare(root):
    assets = asset_directory(root, create=True)
    with tempfile.TemporaryDirectory(prefix="prepare-", dir=root) as temp:
        ca = os.environ["LAB_CA"]
        env = {
            "PATH": os.environ["PATH"], "HOME": temp, "XDG_CACHE_HOME": temp,
            "CURL_CA_BUNDLE": ca, "SSL_CERT_FILE": ca, "UV_CACHE_DIR": str(assets / "uv-cache"),
        }
        print(f"Preparing Hindsight {VERSION} from release {RELEASE}", flush=True)
        prepare_python(assets, env)
        for path, model, row in artifacts(assets / "models"):
            if matches(path, row):
                continue
            print(f'Fetching {model["repo"]}/{row["path"]}', flush=True)
            url = f'https://huggingface.co/{model["repo"]}/resolve/{model["revision"]}/{row["path"]}'
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
                candidate = Path(temporary.name)
            try:
                fetch(url, candidate, env)
                if not matches(candidate, row):
                    raise LabError(f"artifact does not match models.toml: {path}")
                candidate.replace(path)
            finally:
                candidate.unlink(missing_ok=True)
    print(f"Prepared offline assets in {assets}")
