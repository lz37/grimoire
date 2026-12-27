import argparse
import contextlib
import fcntl
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

from prepare import CODE, LabError, VENV, asset_directory, prepare, private_directory
from services import HOST, MODEL, PORTS, isolation, request, session


DSH_HOME = Path("/lab/dsh-home")
PROFILE = "memory-lab"
RUNTIME_MARKER = b"grimoire-memory-lab runtime\n"


def plugin_dir():
    return Path(os.environ.get("LAB_PLUGIN_PATH", "/fixture/plugin"))


@contextlib.contextmanager
def locked_root(root):
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    private_directory(root)
    flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC
    with os.fdopen(os.open(root / ".lock", flags, 0o600), "rb+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise LabError(f"lab already in use: {root}") from error
        yield


def runtime_dir(root, *, create=False):
    path = root / "runtime"
    marker = path / ".grimoire-memory-lab"
    if create:
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
        else:
            marker.write_bytes(RUNTIME_MARKER)
            return path
    if not private_directory(path):
        return None
    try:
        if stat.S_ISREG(marker.lstat().st_mode):
            with marker.open("rb") as file:
                if file.read(len(RUNTIME_MARKER) + 1) == RUNTIME_MARKER:
                    return path
    except FileNotFoundError:
        pass
    raise LabError(f"unmarked lab runtime directory; use a fresh lab root: {path}")


def gpu_mounts(driver_dir):
    if driver_dir is None:
        for location in ("/run/opengl-driver/lib", "/usr/lib/x86_64-linux-gnu", "/usr/lib64", "/usr/lib"):
            candidate = Path(location)
            if (candidate / "libcuda.so.1").is_file():
                driver_dir = candidate
                break
    if driver_dir is not None:
        for prefix in ("cuda", "nvidia-ml", "nvidia-ptxjitcompiler", "nvidia-nvvm", "nvidia-gpucomp", "nvidia-fatbinaryloader"):
            for path in sorted(driver_dir.glob(f"lib{prefix}.so*")):
                if path.is_file():
                    yield from ("--ro-bind", str(path.resolve()), f"/gpu-driver/{path.name}")
    for path in sorted(Path("/dev").glob("nvidia*")):
        if re.fullmatch(r"nvidia(?:[0-9]+|ctl|-uvm|-uvm-tools)", path.name) and stat.S_ISCHR(path.stat().st_mode):
            yield from ("--dev-bind", str(path), str(path))


def checkout_mounts(repo):
    paths = [
        "package.json", "node_modules", "conformance/tools", "target/debug/weaved",
        "target/debug/familiar-kernel", "target/debug/familiar-kernel.libs",
        "e2e/package.json", "e2e/src", "e2e/fixtures", "e2e/node_modules",
        "benchmark/package.json", "benchmark/src", "benchmark/questions", "benchmark/node_modules",
        "packages/legendlore/scripts/hindsight/accept-memory.ts",
    ]
    for package in (repo / "packages").iterdir():
        if (package / "package.json").is_file():
            paths.extend(f"packages/{package.name}/{part}" for part in (
                "package.json", "cordis.patch.yml", "lib", "dist", "node_modules",
            ))
    for path in paths:
        source = (repo / path).resolve()
        if source.exists():
            if not source.is_relative_to(repo):
                raise LabError(f"checkout input points outside the checkout: {path}")
            yield from ("--ro-bind", str(source), f"/checkout/{path}")


def native_roots(repo):
    weaved = repo / "target/debug/weaved"
    if not weaved.is_file() or not (repo / "packages/dsh-grimoire/lib/index.js").is_file():
        raise LabError("build dsh-grimoire and weaved in the default shell before entering with --checkout")
    kernel = repo / "packages/dsh-grimoire/lib/kernel/familiar-kernel"
    if not kernel.is_file():
        kernel = repo / "target/debug/familiar-kernel"
    roots = set()
    for binary in (weaved, kernel):
        if not binary.is_file():
            continue
        result = subprocess.run(["ldd", binary], text=True, capture_output=True, check=False, timeout=10)
        if "not found" in result.stdout or (result.returncode and not re.search(
            r"statically linked|not a dynamic executable", result.stdout + result.stderr,
        )):
            raise LabError(f"cannot resolve {binary.name} runtime libraries from the prepared build")
        for library in re.findall(r"(?:^|\s)(/\S+)", result.stdout):
            root = re.match(r"/nix/store/[^/]+", library)
            if root is None:
                raise LabError(f"rebuild {binary.name} in the default Nix shell; non-Nix loader/library: {library}")
            roots.add(root[0])
    return roots


def store_closure(roots):
    if not roots:
        return set()
    env = {"PATH": os.environ["PATH"], "HOME": "/var/empty", "NIX_CONF_DIR": "/var/empty"}
    return set(subprocess.check_output(["nix-store", "-qR", *sorted(roots)], env=env, text=True).splitlines())


def config_profile():
    plugin = plugin_dir()
    if not (plugin / "lib/index.js").is_file():
        raise LabError("build the plugin for --checkout or stage it at <fixture>/plugin")
    profile = DSH_HOME / "profiles" / PROFILE
    modules = profile / "node_modules"
    modules.mkdir(parents=True, exist_ok=True)
    link = modules / "dsh-grimoire"
    link.unlink(missing_ok=True)
    link.symlink_to(plugin, target_is_directory=True)
    (profile / "package.json").write_text(json.dumps({
        "name": "dsh-profile-memory-lab",
        "private": True,
        "dependencies": {"dsh-grimoire": f"link:{plugin}"},
        "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-grimoire"]}},
    }, indent=2) + "\n")
    (profile / "pnpm-workspace.yaml").write_text(
        "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n"
    )
    (profile / "cordis.yml").write_text("[]\n")
    (profile / "cordis.patch.yml").write_text(f'''- insert:
    - id: host-webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config: {{ host: {HOST}, port: 54389 }}
    - id: grimoire-mode
      name: dsh-grimoire/mode
      config: {{ preset: '*' }}
- id: tool-registry-native
  disabled: true
- id: tool-registry-ptc
  disabled: false
- id: dsh-grimoire
  config:
    lsp: {{ configHints: false }}
    memory:
      provider: hindsight
      autoRecall: false
      options:
        url: http://{HOST}:{PORTS["hindsight"]}
        bank: legend-lab
        singleTagGuard: true
- id: llm-pi-ai
  config:
    providers:
      local:
        displayName: Memory lab
        api: openai-completions
        baseURL: http://{HOST}:{PORTS["model"]}/v1
        apiKeyEnv: DSH_LOCAL_API_KEY
        compat:
          supportsUsageInStreaming: false
          maxTokensField: max_tokens
        models:
          - id: {MODEL}
            name: Qwen3 8B
            contextWindow: 32768
            maxTokens: 2048
            input: [text]
- id: agent-default-model
  config: {{ provider: local, model: {MODEL} }}
- id: auxiliary-model-session-title
  config: {{ model: primary }}
''')


def entered(command):
    if (plugin_dir() / "package.json").is_file():
        config_profile()
    return session(command or ["bash", "--noprofile", "--norc", "-i"])


def enter(root, args):
    assets = asset_directory(root)
    state = runtime_dir(root, create=True)
    bwrap = [
        "bwrap", "--unshare-user", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
        "--cap-drop", "ALL", "--hostname", "memory-lab", "--new-session", "--die-with-parent",
        "--clearenv", "--ro-bind", str(CODE), "/lab-code",
        "--bind", str(state), "/lab", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/dev/shm",
        "--tmpfs", "/tmp", "--tmpfs", "/work", "--tmpfs", "/home/lab", "--chdir", "/work",
        "--dir", "/gpu-driver", "--dir", "/models", "--dir", "/assets",
        "--symlink", shutil.which("bash"), "/bin/sh", "--symlink", shutil.which("bash"), "/bin/bash",
        "--symlink", shutil.which("env"), "/usr/bin/env",
    ]
    if (assets / VENV).is_dir():
        bwrap.extend(("--ro-bind", str(assets / VENV), f"/assets/{VENV}"))
    if not args.empty_models and (assets / "models").is_dir():
        bwrap.extend(("--ro-bind", str(assets / "models"), "/models"))
    if args.fixture is not None:
        fixture = args.fixture.resolve(strict=True)
        if not fixture.is_dir():
            raise LabError("--fixture must be a directory containing only lab inputs")
        bwrap.extend(("--ro-bind", str(fixture), "/fixture"))
    bwrap.extend(gpu_mounts(args.driver_dir))
    env = {
        "PATH": "/lab-code:" + os.environ["PATH"], "SHELL": shutil.which("bash"), "TERM": "dumb",
        "HOME": "/home/lab", "USER": "memory-lab", "LOGNAME": "memory-lab", "LANG": "C.UTF-8",
        "TMPDIR": "/tmp", "XDG_CONFIG_HOME": "/home/lab/config", "XDG_CACHE_HOME": "/home/lab/cache",
        "XDG_DATA_HOME": "/home/lab/share", "XDG_STATE_HOME": "/home/lab/state",
        "DSH_HOME": str(DSH_HOME), "DSH_TELEMETRY_DISABLED": "1", "DSH_LOCAL_API_KEY": "memory-lab-local",
        "HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1", "TRANSFORMERS_OFFLINE": "1",
        "PYTHON_DOTENV_DISABLED": "1", "LITELLM_LOCAL_MODEL_COST_MAP": "True", "OTEL_SDK_DISABLED": "true",
        "LAB_PY_LIBS": os.environ["LAB_PY_LIBS"],
        "GRIMOIRE_E2E_OUT": "/lab/evidence",
        "GRIMOIRE_MEMORY_URL": f"http://{HOST}:{PORTS['hindsight']}",
        "GRIMOIRE_MEMORY_BANK": "legend-lab",
        "GRIMOIRE_MEMORY_MODEL_URL": f"http://{HOST}:{PORTS['model']}/v1",
        "GRIMOIRE_MEMORY_MODEL": MODEL,
    }
    uid, gid = os.getuid(), os.getgid()
    contents = {
        "passwd": f"memory-lab:x:{uid}:{gid}:Memory lab:/home/lab:{env['SHELL']}\n",
        "group": f"memory-lab:x:{gid}:\n",
        "hosts": "127.0.0.1 localhost\n",
        "nsswitch.conf": "passwd: files\ngroup: files\nhosts: files\n",
    }
    store = set(Path(os.environ["LAB_STORE_PATHS"]).read_text().splitlines())
    native = set()
    if args.checkout:
        repo = CODE.parents[1]
        native = native_roots(repo)
        bwrap.extend(checkout_mounts(repo))
        env["LAB_PLUGIN_PATH"] = "/checkout/packages/dsh-grimoire"
        env["WEAVED_BIN"] = "/checkout/target/debug/weaved"
    if args.bench_runtime is not None:
        if not args.checkout:
            raise LabError("--bench-runtime requires --checkout")
        runtime = str(args.bench_runtime.resolve(strict=True))
        if not re.fullmatch(r"/nix/store/[^/]+", runtime) or not Path(runtime, "paths").is_file():
            raise LabError("--bench-runtime must name the prepared benchmark/runtime.nix output")
        node = Path(shutil.which("node")).parts[:4]
        bench = store_closure({runtime, str(Path(*node)), *native})
        store.update(bench)
        contents["memory-lab-bench-closure"] = "\n".join(sorted(bench)) + "\n"
        env["BENCH_RUNTIME"] = runtime
        env["GRIMOIRE_MEMORY_BENCH_CLOSURE"] = "/etc/memory-lab-bench-closure"
    else:
        store.update(store_closure(native - store))
    for path in sorted(store):
        bwrap.extend(("--ro-bind", path, path))
    for key, value in env.items():
        bwrap.extend(("--setenv", key, value))
    with contextlib.ExitStack() as stack:
        descriptors = []
        for filename, content in contents.items():
            fd = os.memfd_create(filename, os.MFD_CLOEXEC)
            stack.callback(os.close, fd)
            os.write(fd, content.encode())
            os.lseek(fd, 0, os.SEEK_SET)
            descriptors.append(fd)
            bwrap.extend(("--ro-bind-data", str(fd), f"/etc/{filename}"))
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        return subprocess.run(
            [*bwrap, "--", sys.executable, "-E", "-s", "-B", "/lab-code/lab.py", "_session", *command],
            pass_fds=descriptors, check=False,
        ).returncode


def main(argv):
    if argv[:1] == ["_session"] and CODE == Path("/lab-code"):
        return entered(argv[1:])
    parser = argparse.ArgumentParser(prog="memory-lab")
    if CODE == Path("/lab-code"):
        actions = parser.add_subparsers(dest="action", required=True)
        for name in ("start", "health", "device", "evidence", "isolation", "stop", "fault", "restore", "dsh"):
            cmd = actions.add_parser(name)
            if name in ("fault", "restore"):
                cmd.add_argument("service", choices=["model", "hindsight"])
            if name == "dsh":
                cmd.add_argument("command", nargs=argparse.REMAINDER)
        args = parser.parse_args(argv)
        if args.action == "isolation":
            print(isolation())
            return 0
        if args.action == "dsh":
            command = args.command[1:] if args.command[:1] == ["--"] else args.command
            if command != ["--dump-config"]:
                request("health")
            if not plugin_dir().exists():
                raise LabError("use --checkout, or stage a built plugin at <fixture>/plugin and pass --fixture")
            os.execvp("dsh", ["dsh", "--profile", PROFILE, *command])
        print(request(f"{args.action} {args.service}" if args.action in ("fault", "restore") else args.action))
        return 0
    if os.getuid() == 0:
        raise LabError("run this lab as an unprivileged user, not as root")
    parser.add_argument("--root", type=Path, default=Path(f"/var/tmp/grimoire-memory-lab-{os.getuid()}"))
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("prepare", help="fetch and verify public pinned dependencies and models")
    actions.add_parser("clean", help="delete the lab's runtime data, keeping prepared assets")
    launch = actions.add_parser("enter", help="enter a loopback-only lab without starting services")
    launch.add_argument("--empty-models", action="store_true", help="hide all model files for a negative startup test")
    launch.add_argument("--fixture", type=Path, help="read-only directory of explicit synthetic test inputs")
    launch.add_argument("--checkout", action="store_true", help="mount only the checkout's built product and harness inputs")
    launch.add_argument("--bench-runtime", type=Path, help="prepared Nix benchmark runtime for --checkout")
    launch.add_argument("--driver-dir", type=Path, help="location of host NVIDIA driver libraries")
    launch.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    root = args.root.absolute()
    with locked_root(root):
        if args.action == "prepare":
            prepare(root)
        elif args.action == "clean":
            state = runtime_dir(root)
            if state is not None:
                shutil.rmtree(state)
            print("runtime data removed; prepared assets retained")
        else:
            return enter(root, args)
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main(sys.argv[1:]))
    except (LabError, OSError, subprocess.SubprocessError) as error:
        print(f"memory-lab: {error}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
