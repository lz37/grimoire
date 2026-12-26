"""Exercise the launcher and its failure paths without prepared models or inference."""

import errno
import os
import socket
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from services import HOST, PORTS


SENTINELS = {
    "HINDSIGHT_API_LLM_BASE_URL": "http://memory-lab-test.invalid",
    "LITELLM_API_KEY": "lab-test-litellm",
    "OPENAI_API_KEY": "lab-test-openai",
    "HTTPS_PROXY": "http://memory-lab-proxy.invalid",
    "DSH_HOME": "/nonexistent/memory-lab-test-home",
}


def call(args, expected=None, **kwargs):
    result = subprocess.run(["memory-lab", *args], capture_output=True, text=True, **kwargs)
    if expected is None:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode != 0 and expected in result.stderr, (result.returncode, result.stderr)
    return result


def inside(port, poison):
    assert os.environ.get("DSH_HOME") == "/lab/dsh-home"
    assert all(name not in os.environ for name in SENTINELS if name != "DSH_HOME")
    assert not Path(poison).exists(), "host .env is visible inside the lab"
    with socket.socket() as client:
        client.settimeout(1)
        assert client.connect_ex((HOST, int(port))) == errno.ECONNREFUSED, "host listener is reachable"
    call(["isolation"])
    error = call(["start"], "missing or incomplete assets").stderr
    for artifact in ("Qwen3-8B-Q4_K_M.gguf", "/models/e5/tokenizer.json", "/models/rerank/onnx/model.onnx"):
        assert artifact in error, error
    with socket.socket() as conflicting:
        conflicting.bind((HOST, PORTS["hindsight"]))
        conflicting.listen()
        call(["start"], f"hindsight: cannot bind {HOST}:{PORTS['hindsight']}")
        call(["health"], "postgres: not listening in this lab")
        call(["dsh", "--", "synthetic prompt"], "postgres: not listening in this lab")
        call(["dsh", "--", "--dump-config"], "use --checkout")
    call(["stop"])
    Path("/lab/probe-state").touch()


def denied_paths(parent):
    foreign = parent / "unrelated"
    foreign.mkdir(mode=0o700)
    receipt = foreign / "keep"
    receipt.write_text("not lab state")
    root = parent / "unsafe"
    root.mkdir(mode=0o700)
    runtime = root / "runtime"
    enter = ["--root", str(root), "enter", "--", "true"]
    clean = ["--root", str(root), "clean"]

    runtime.symlink_to(foreign, target_is_directory=True)
    call(enter, "not a private lab directory")
    call(clean, "not a private lab directory")
    assert receipt.read_text() == "not lab state"
    runtime.unlink()

    runtime.mkdir(mode=0o700)
    unrelated = runtime / "keep"
    unrelated.write_text("unmarked runtime data")
    call(enter, "unmarked lab runtime directory")
    call(clean, "unmarked lab runtime directory")
    assert unrelated.read_text() == "unmarked runtime data"
    unrelated.unlink()
    runtime.rmdir()

    assets = root / "assets"
    assets.symlink_to(foreign, target_is_directory=True)
    call(enter, "not a private lab directory")
    assets.unlink()
    assets.mkdir(mode=0o700)
    models = assets / "models"
    models.symlink_to(foreign, target_is_directory=True)
    call(enter, "not a private lab directory")
    models.unlink()
    models.mkdir(mode=0o700)
    (models / "e5").mkdir(mode=0o700)
    (models / "e5/onnx").symlink_to(foreign, target_is_directory=True)
    call(enter, "not a private lab directory")
    assert not runtime.exists(), "a rejected asset layout created lab runtime state"


def outside():
    with TemporaryDirectory(prefix="grimoire-memory-lab-check-") as tmp:
        parent = Path(tmp)
        denied_paths(parent)
        root = parent / "lab"
        poison = parent / ".env"
        poison.write_text("HINDSIGHT_API_LLM_BASE_URL=http://memory-lab-dotenv-test.invalid\n")
        (root / "assets").mkdir(mode=0o700, parents=True)
        root.chmod(0o700)
        asset = root / "assets/would-be-kept"
        asset.touch()
        with socket.socket() as host:
            host.bind((HOST, 0))
            host.listen()
            port = str(host.getsockname()[1])
            args = ["--root", str(root), "enter", "--empty-models", "--", "python3.13", "-B",
                    "/lab-code/check.py", "inside", port, str(poison)]
            env = {name: value for name, value in os.environ.items() if name not in SENTINELS}
            call(args, env={**env, **SENTINELS})
            call(args, env=env)
        assert (root / "runtime/probe-state").exists(), "stop deleted runtime data"
        call(["--root", str(root), "clean"])
        assert not (root / "runtime").exists() and asset.exists(), "clean did not keep assets separate"
    print("memory lab: environment, loopback isolation, client admission, assets and cleanup passed")


if __name__ == "__main__":
    if sys.argv[1:2] == ["inside"]:
        inside(*sys.argv[2:])
    else:
        outside()
