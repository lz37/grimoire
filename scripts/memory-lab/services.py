import contextlib
import errno
import http.client
import json
import os
import re
import signal
import socket
import subprocess
import tempfile
import time
from pathlib import Path

from prepare import LabError, PYTHON, VERSION, need_assets


HOST = "127.0.0.1"
PORTS = {"postgres": 55432, "model": 58080, "hindsight": 58888}
MODEL = "qwen3-8b"
ASSETS = Path("/assets")
MODELS = Path("/models")
STATE = Path("/lab")
CONTROL = "/tmp/memory-lab.sock"
DB = "memory_lab"
PG_ARGS = ["-h", HOST, "-p", str(PORTS["postgres"]), "-U", DB]


def port_ready_to_bind(name):
    port = PORTS[name]
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((HOST, port))
        except OSError as error:
            raise LabError(f"{name}: cannot bind {HOST}:{port} inside this lab: {error.strerror}") from error


def owns_listener(process, port):
    # A successful GET is not readiness if another process won the bind.
    address = f"0100007F:{port:04X}"
    listeners = set()
    for row in Path("/proc/net/tcp").read_text().splitlines()[1:]:
        fields = row.split()
        if fields[1] == address and fields[3] == "0A":
            listeners.add(f"socket:[{fields[9]}]")
    if not listeners:
        return False
    try:
        for fd in Path(f"/proc/{process.pid}/fd").iterdir():
            with contextlib.suppress(FileNotFoundError):
                if os.readlink(fd) in listeners:
                    return True
    except FileNotFoundError:
        return False
    return False


def http_ok(name, path):
    conn = http.client.HTTPConnection(HOST, PORTS[name], timeout=2)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        return response.status == 200, response.read(65536)
    except (OSError, http.client.HTTPException):
        return False, b""
    finally:
        conn.close()


def model_ready():
    if not http_ok("model", "/health")[0]:
        return False
    ok, body = http_ok("model", "/v1/models")
    if not ok:
        return False
    try:
        return any(model["id"] == MODEL for model in json.loads(body)["data"])
    except (ValueError, KeyError, TypeError):
        return False


def hindsight_ready():
    if not http_ok("hindsight", "/health/ready")[0]:
        return False
    ok, body = http_ok("hindsight", "/version")
    if not ok:
        return False
    try:
        return json.loads(body)["api_version"] == VERSION
    except (ValueError, KeyError, TypeError):
        return False


def isolation():
    if {name for _, name in socket.if_nameindex()} != {"lo"}:
        raise LabError("sandbox must have only the loopback network interface")
    # TEST-NET, not a service or a DNS name. With no route, no packet is sent.
    with socket.socket() as sock:
        sock.settimeout(1)
        if sock.connect_ex(("192.0.2.1", 9)) != errno.ENETUNREACH:
            raise LabError("sandbox unexpectedly has a non-loopback route")
    return "loopback only; non-loopback IPv4 has no route"


def device():
    env = dict(os.environ, LD_LIBRARY_PATH="/gpu-driver")
    result = subprocess.run(
        ["llama-server", "--list-devices"], env=env, text=True, capture_output=True, timeout=12,
    )
    if result.returncode != 0 or not re.search(r"^\s*CUDA0:", result.stdout, flags=re.MULTILINE):
        detail = (result.stderr + result.stdout).strip()
        raise LabError(f"model/device: CUDA0 unavailable; check driver and NVIDIA device access\n{detail}")
    return result.stdout.strip()


def hindsight_env():
    settings = {
        "DATABASE_URL": f"postgresql://{DB}@{HOST}:{PORTS['postgres']}/{DB}",
        "DATABASE_SCHEMA": "public",
        "RUN_MIGRATIONS_ON_STARTUP": "false",
        "VECTOR_EXTENSION": "pgvector",
        "TEXT_SEARCH_EXTENSION": "native",
        "LLM_PROVIDER": "openai",
        "LLM_BASE_URL": f"http://{HOST}:{PORTS['model']}/v1",
        "LLM_API_KEY": "memory-lab-local",
        "LLM_MODEL": MODEL,
        "LLM_TEMPERATURE_RETAIN": "0",
        "LLM_MAX_CONCURRENT": "1",
        "LLM_MAX_RETRIES": "1",
        "LLM_CONNECT_TIMEOUT": "2",
        "LLM_TIMEOUT": "90",
        "LLM_OPENAI_COMPATIBLE_ENFORCE_SCHEMA": "true",
        "LLM_VISION": "false",
        "LLM_TRACE_ENABLED": "false",
        "SKIP_LLM_VERIFICATION": "true",
        "MCP_ENABLED": "false",
        "ENABLE_BANK_CONFIG_API": "false",
        "ENABLE_BANK_LLM_HEALTH": "false",
        "WORKER_ENABLED": "true",
        "WORKER_MAX_SLOTS": "2",
        # The 1.3 default reserves both slots for consolidation, starving retains.
        "WORKER_CONSOLIDATION_RESERVED_SLOTS": "1",
        "WORKER_SHUTDOWN_DRAIN_SECONDS": "2",
        "WORKER_MAX_RETRIES": "1",
        "WORKER_TASK_RETRY_BACKOFF_SECONDS": "2",
        "ENABLE_OBSERVATIONS": "true",
        # Enhanced recall must be attributable to live facts, not retained raw chunks.
        "STORE_DOCUMENT_TEXT": "false",
        "RECALL_INCLUDE_CHUNKS": "false",
        "RETAIN_CHUNK_SIZE": "1500",
        "RETAIN_BATCH_TOKENS": "4096",
        "RETAIN_MAX_COMPLETION_TOKENS": "2048",
        "RETAIN_SUBBATCH_CONCURRENCY": "1",
        "CONSOLIDATION_LLM_BATCH_SIZE": "4",
        "CONSOLIDATION_MAX_TOKENS": "4096",
        "CONSOLIDATION_MAX_COMPLETION_TOKENS": "2048",
        "EMBEDDINGS_PROVIDER": "onnx",
        "EMBEDDINGS_ONNX_MODEL_PATH": str(MODELS / "e5/onnx/model.onnx"),
        "EMBEDDINGS_ONNX_TOKENIZER_NAME_OR_PATH": str(MODELS / "e5"),
        "EMBEDDINGS_ONNX_DIMENSIONS": "384",
        "EMBEDDINGS_ONNX_QUERY_PREFIX": "query: ",
        "EMBEDDINGS_ONNX_PASSAGE_PREFIX": "passage: ",
        "EMBEDDINGS_ONNX_DEVICE": "cpu",
        "RERANKER_PROVIDER": "onnx",
        "RERANKER_ONNX_MODEL_PATH": str(MODELS / "rerank/onnx/model.onnx"),
        "RERANKER_ONNX_TOKENIZER_NAME_OR_PATH": str(MODELS / "rerank"),
    }
    env = dict(os.environ, LD_LIBRARY_PATH=os.environ["LAB_PY_LIBS"], OMP_NUM_THREADS="4")
    env.update({f"HINDSIGHT_API_{key}": value for key, value in settings.items()})
    return env


class Services:
    def __init__(self):
        self.children = {}
        self.onnx_runs = []
        self.pgdata = STATE / "postgres"
        self.logs = STATE / "logs"
        self.logs.mkdir(exist_ok=True)

    def wait_ready(self, name, timeout, check):
        process = self.children[name]
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if (status := process.poll()) is not None:
                raise LabError(f"{name}: exited ({status}); see {self.logs / (name + '.log')}")
            if owns_listener(process, PORTS[name]) and check():
                return
            time.sleep(0.2)
        raise LabError(f"{name}: readiness timed out; see {self.logs / (name + '.log')}")

    def launch(self, name, args, env=None):
        with (self.logs / f"{name}.log").open("ab") as log:
            self.children[name] = subprocess.Popen(
                args, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True,
            )

    def postgres(self):
        if not (self.pgdata / "PG_VERSION").is_file():
            with (self.logs / "postgres.log").open("ab") as log:
                try:
                    subprocess.run(
                        ["initdb", "-D", self.pgdata, "-U", DB, "--auth=trust", "--locale=C", "--encoding=UTF8"],
                        stdin=subprocess.DEVNULL, stdout=log, stderr=log, timeout=30, check=True,
                    )
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                    raise LabError(f"postgres: initdb failed; see {self.logs / 'postgres.log'}") from error
        self.launch(
            "postgres", ["postgres", "-D", self.pgdata, "-h", HOST, "-p", str(PORTS["postgres"]), "-k", ""],
        )
        self.wait_ready("postgres", 15, lambda: subprocess.run(
            ["pg_isready", *PG_ARGS, "-d", "postgres", "-t", "1", "-q"], check=False,
        ).returncode == 0)

        with (self.logs / "postgres.log").open("ab") as log:
            def sql(db, statement):
                return subprocess.check_output(
                    ["psql", *PG_ARGS, "-d", db, "-XAt", "-v", "ON_ERROR_STOP=1", "-c", statement],
                    text=True, stderr=log, timeout=5,
                ).strip()

            try:
                if sql("postgres", f"SELECT 1 FROM pg_database WHERE datname = '{DB}'") != "1":
                    sql("postgres", f"CREATE DATABASE {DB}")
                sql(DB, "CREATE EXTENSION IF NOT EXISTS vector")
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                raise LabError(f"postgres: database/pgvector setup failed; see {self.logs / 'postgres.log'}") from error

    def guard_database(self):
        path = self.logs / "single-tag-guard.log"
        steps = (
            ("Hindsight migration", [ASSETS / PYTHON, "-I", "-B", "/lab-code/migrate.py"], 60),
            ("single-tag guard", [
                "psql", *PG_ARGS, "-d", DB, "-Xqw", "-v", "ON_ERROR_STOP=1", "--single-transaction",
                "-f", "/lab-code/single-tag-guard.sql", "-f", "/lab-code/single-tag-guard-corpus.sql",
            ], 20),
        )
        with path.open("ab") as log:
            for stage, argv, timeout in steps:
                try:
                    subprocess.run(
                        argv, env=hindsight_env(), stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                        timeout=timeout, check=True,
                    )
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                    raise LabError(f"{stage}: failed before starting the API; see {path}") from error

    def model(self):
        device()
        self.launch("model", [
            "llama-server", "--host", HOST, "--port", str(PORTS["model"]), "--alias", MODEL,
            "--model", MODELS / "qwen/Qwen3-8B-Q4_K_M.gguf", "--ctx-size", "32768", "--parallel", "1",
            "--device", "CUDA0", "--gpu-layers", "all", "--fit", "off", "--jinja", "--reasoning", "off",
            "--offline", "--no-webui", "--no-warmup", "--metrics",
        ], dict(os.environ, LD_LIBRARY_PATH="/gpu-driver"))
        self.wait_ready("model", 90, model_ready)

    def hindsight(self):
        with tempfile.NamedTemporaryFile(prefix="onnx-", suffix=".ndjson", dir=self.logs, delete=False) as log:
            path = Path(log.name)
        env = dict(hindsight_env(), LAB_ONNX_RECEIPTS=str(path))
        self.launch("hindsight", [
            ASSETS / PYTHON, "-I", "-B", "/lab-code/serve.py", "--host", HOST,
            "--port", str(PORTS["hindsight"]), "--workers", "1", "--no-access-log",
        ], env)
        self.wait_ready("hindsight", 120, hindsight_ready)
        # Startup validates both graphs with its own fixed inputs. Keep that out of serving evidence,
        # including on subsequent API restarts within this lab session.
        self.onnx_runs.append((path, path.stat().st_size))

    def evidence(self):
        results = {graph: {"calls": 0, "elapsed_ns": 0} for graph in ("embedding", "rerank")}
        for path, ready_offset in self.onnx_runs:
            with path.open("rb") as receipt:
                receipt.seek(ready_offset)
                for line in receipt:
                    record = json.loads(line)
                    if record["providers"] != ["CPUExecutionProvider"]:
                        raise LabError("ONNX receipt did not come from the CPU execution provider")
                    result = results[record["graph"]]
                    result["calls"] += 1
                    result["elapsed_ns"] += record["elapsed_ns"]
        return json.dumps(results)

    def ready(self):
        for name in PORTS:
            child = self.children.get(name)
            if child is None or child.poll() is not None or not owns_listener(child, PORTS[name]):
                raise LabError(f"{name}: not listening in this lab; see {self.logs / (name + '.log')}")
        if not model_ready():
            raise LabError("model: loopback health or pinned model identity check failed")
        if not hindsight_ready():
            raise LabError("hindsight: database readiness or API version check failed")
        return f"PostgreSQL/pgvector (single-tag guard), CUDA {MODEL} and Hindsight {VERSION} ready"

    def start(self):
        if self.children:
            raise LabError("services already started; use health, restore model, or stop first")
        for name in PORTS:
            port_ready_to_bind(name)
        need_assets(ASSETS, MODELS)
        try:
            self.postgres()
            self.guard_database()
            self.model()
            self.hindsight()
            return self.ready()
        except BaseException:
            self.stop()
            raise

    def stop_child(self, name, sig):
        child = self.children.pop(name, None)
        if child is None or child.poll() is not None:
            return False
        child.send_signal(sig)
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            return True
        return False

    def stop(self):
        forced = []
        for name, sig in (("hindsight", signal.SIGTERM), ("model", signal.SIGTERM), ("postgres", signal.SIGINT)):
            if self.stop_child(name, sig):
                forced.append(name)
        return "stopped; data retained" + (f" (forced: {', '.join(forced)})" if forced else "")

    def fault(self, name):
        child = self.children.get(name)
        if child is None or child.poll() is not None:
            raise LabError(f"{name}: not running")
        self.stop_child(name, signal.SIGKILL)
        return f"{name} stopped; other services and data left in place"

    def restore(self, name):
        if not self.children:
            raise LabError("start the stack first")
        child = self.children.get(name)
        if child is not None and child.poll() is None:
            raise LabError(f"{name}: already running")
        port_ready_to_bind(name)
        try:
            if name == "model":
                self.model()
            else:
                self.guard_database()
                self.hindsight()
        except BaseException:
            self.stop_child(name, signal.SIGTERM)
            raise
        return f"{name} restored; use health to check the whole stack"


def session(command):
    isolation()
    services = Services()
    actions = {
        "start": services.start, "stop": services.stop, "health": services.ready, "device": device,
        "evidence": services.evidence,
        "fault model": lambda: services.fault("model"), "restore model": lambda: services.restore("model"),
        "fault hindsight": lambda: services.fault("hindsight"),
        "restore hindsight": lambda: services.restore("hindsight"),
    }
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(CONTROL)
        server.listen(4)
        server.settimeout(0.25)
        child = subprocess.Popen(command)
        try:
            while (status := child.poll()) is None:
                try:
                    conn, _ = server.accept()
                except TimeoutError:
                    continue
                with conn, conn.makefile("rb") as request:
                    conn.settimeout(1)
                    try:
                        action = actions.get(request.readline(128).decode("ascii", errors="replace").strip())
                        if action is None:
                            raise LabError("unknown lab action")
                        message = action()
                        conn.sendall(b"OK\n" + message.encode())
                    except (LabError, OSError, subprocess.SubprocessError) as error:
                        with contextlib.suppress(OSError):
                            conn.sendall(f"ERROR\n{error}".encode())
            return status if status >= 0 else 128 - status
        finally:
            services.stop()


def request(action):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(420)
        conn.connect(CONTROL)
        conn.sendall((action + "\n").encode())
        with conn.makefile() as response:
            status = response.readline().strip()
            message = response.read()
        if status != "OK":
            raise LabError(message or "lab supervisor exited without a response")
        return message
