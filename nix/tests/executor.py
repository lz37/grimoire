import base64
import hashlib
import json
import re
import shlex
import time

# Loaded by executor-vm.nix inside the NixOS test driver.
admin = "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl"
if backend == "docker":
    machine.wait_for_unit("docker.service")
    machine.succeed("docker load -i /tmp/kernel.tar")
    list_instances = (
        "docker ps -aq --no-trunc --filter label=grimoire.deployment=external-test"
    )
else:
    machine.wait_for_unit("postgresql.service")
    machine.succeed("systemctl start history-cache")
    machine.wait_until_succeeds("valkey-cli ping | grep -qx PONG")
    machine.wait_for_unit("k3s.service")
    machine.wait_until_succeeds(f"{admin} get nodes | grep -w Ready", timeout=180)
    machine.succeed("k3s ctr images import /tmp/kernel.tar")
    machine.succeed(f"{admin} create namespace familiar")
    machine.succeed(f"{admin} create namespace other")
    ns = f"{admin} -n familiar"
    machine.succeed(f"{ns} create serviceaccount controller")
    # The packaged process is given only the namespace operations used for
    # scheduling. The VM test driver alone holds the cluster credentials.
    machine.succeed(f"{ns} create role executor --verb=create,get,list,watch,delete --resource=pods")
    machine.succeed(f"{ns} create role stream --verb=get,create --resource=pods/attach")
    for role in ["executor", "stream"]:
        machine.succeed(f"{ns} create rolebinding {role} --role={role} --serviceaccount=familiar:controller")
    machine.succeed(
        f"{ns} apply -f - <<'EOF'\n"
        "apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\n"
        "metadata: {name: isolated}\nspec: {podSelector: {}, policyTypes: [Ingress, Egress]}\nEOF"
    )
    machine.succeed("install -d -m 0700 -o operator /run/familiar")
    machine.succeed(f"umask 077; {ns} create token controller > /run/familiar/token")
    machine.succeed(
        f"{admin} config view --minify --flatten --raw -o json | jq '"
        '.users=[{name:"runner",user:{tokenFile:"/run/familiar/token"}}] | '
        '.contexts[0].name="executor" | .contexts[0].context.user="runner" | '
        '."current-context"="executor"' + "' > /run/familiar/client.json"
    )
    machine.succeed("chown operator /run/familiar/*; chmod 0600 /run/familiar/*")
    client = "kubectl --kubeconfig /run/familiar/client.json"
    machine.fail(f"{client} auth can-i list secrets --namespace familiar")
    # The new split create + attach + confirmed delete path needs exactly these
    # namespaced permissions and no cluster-wide or secret access.
    for verb, resource in [
        ("create", "pods"),
        ("get", "pods"),
        ("list", "pods"),
        ("watch", "pods"),
        ("delete", "pods"),
        ("get", "pods/attach"),
        ("create", "pods/attach"),
    ]:
        machine.succeed(f"{client} auth can-i {verb} {resource} --namespace familiar")
    machine.fail(f"{client} auth can-i get nodes")
    machine.fail(f"{client} auth can-i delete pods --namespace other")
    machine.fail(f"{client} auth can-i create pods --namespace other")
    list_instances = f"{ns} get pods -o name -l grimoire.deployment=external-test"

MEMORY_BYTES = 256 * 1024 * 1024
PROVIDER = "/etc/executor-provider.py"
EVENTS = "/tmp/executor-events"
GATE = "/tmp/executor-gate"
LOCAL_EVENTS = "/tmp/local-events"
LOCAL_GATE = "/tmp/local-gate"
INSTANCE_DIR = "/var/lib/operator/grimoire/kernels/instances"
excluded_instances = set()
samples = {"backend": backend}


def write_text(path, text):
    data = base64.b64encode(text.encode("utf-8")).decode("ascii")
    machine.succeed(f"printf %s '{data}' | base64 -d > {path}")


def write_operator_text(path, text):
    data = base64.b64encode(text.encode("utf-8")).decode("ascii")
    machine.succeed(f"printf %s '{data}' | base64 -d > {path}")
    machine.succeed(f"chown operator:operator {path}; chmod 0600 {path}")


def start_provider(port, scenario, log_path, gate_path, err_path):
    write_text(f"/tmp/executor-scenario-{port}.json", json.dumps(scenario))
    machine.succeed(f"rm -f {log_path} {gate_path} {err_path}")
    machine.succeed(
        f"nohup python3 {PROVIDER} {port} /tmp/executor-scenario-{port}.json "
        f"{log_path} {gate_path} > {err_path} 2>&1 < /dev/null &"
    )
    machine.wait_until_succeeds(f"grep -q 'provider listening' {err_path}", timeout=30)
    machine.succeed(f"touch {gate_path}")


def stop_provider(port):
    machine.succeed(f"pkill -f '[e]xecutor-provider.py {port}' >/dev/null 2>&1 || true")


def cell_step(code, barrier, reset=False, wait_ms=90000):
    args = {"code": code, "timeout_ms": 90000}
    if wait_ms is not None:
        args["wait_ms"] = wait_ms
    if reset:
        args["reset"] = True
    return {
        "tool": "code_mode",
        "args": args,
        "signal": f"/tmp/{barrier}-ready",
        "wait_for": f"/tmp/{barrier}-continue",
    }


def text_step(text, barrier):
    return {
        "text": text,
        "signal": f"/tmp/{barrier}-ready",
        "wait_for": f"/tmp/{barrier}-continue",
    }


def wait_ready(name, service="operator"):
    machine.wait_until_succeeds(
        f"test -e /tmp/{name}-ready || ! systemctl is-active --quiet {service}",
        timeout=180,
    )
    machine.succeed(
        f"test -e /tmp/{name}-ready || {{ journalctl -u {service} --no-pager -o cat | tail -40; exit 1; }}"
    )
    return time.monotonic()


def release(name):
    machine.succeed(f"touch /tmp/{name}-continue")


def wait_service_exit(service):
    machine.wait_until_succeeds(f"! systemctl is-active --quiet {service}", timeout=180)
    machine.succeed(f"systemctl show {service} -p Result | grep Result=success")


def provider_rows(log_path):
    text = machine.succeed(f"cat {log_path} 2>/dev/null || true")
    rows = []
    for line in text.splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def provider_requests(log_path):
    return [row for row in provider_rows(log_path) if row.get("kind") == "request"]


def last_request(log_path, expected=None):
    rows = provider_requests(log_path)
    assert rows, "provider recorded no request"
    row = rows[-1]
    if expected is not None:
        assert row.get("request") == expected, row
    return row


def instances():
    out = machine.succeed(list_instances).strip()
    return out.splitlines() if out else []


def kernel_instances():
    return [item for item in instances() if item not in excluded_instances]


def inspect_instance(instance):
    if backend == "docker":
        return json.loads(machine.succeed(f"docker inspect {shlex.quote(instance)}"))[0]
    return json.loads(machine.succeed(f"{ns} get {shlex.quote(instance)} -o json"))


def instance_exists(instance):
    if backend == "docker":
        status, _ = machine.execute(f"docker inspect {shlex.quote(instance)} >/dev/null 2>&1")
        return status == 0
    status, _ = machine.execute(f"{ns} get {shlex.quote(instance)} >/dev/null 2>&1")
    return status == 0


def instance_running(instance):
    if backend == "docker":
        status, out = machine.execute(
            f"docker inspect -f '{{{{.State.Running}}}}' {shlex.quote(instance)} 2>/dev/null"
        )
        return status == 0 and out.strip() == "true"
    status, out = machine.execute(f"{ns} get {shlex.quote(instance)} -o json 2>/dev/null")
    if status != 0:
        return False
    try:
        pod = json.loads(out)
    except Exception:
        return False
    if pod.get("status", {}).get("phase") != "Running":
        return False
    conditions = {
        condition.get("type"): condition.get("status")
        for condition in pod.get("status", {}).get("conditions", [])
        if isinstance(condition, dict)
    }
    return conditions.get("Ready") == "True"


def wait_one_kernel_ready(timeout=180):
    deadline = time.time() + timeout
    while time.time() < deadline:
        current = kernel_instances()
        if len(current) == 1 and instance_running(current[0]):
            return current[0]
        time.sleep(0.1)
    raise AssertionError(f"kernel did not become ready: {kernel_instances()}")


def wait_instance_gone(instance, timeout=60):
    if backend == "docker":
        command = f"! docker inspect {shlex.quote(instance)} >/dev/null 2>&1"
    else:
        command = f"! {ns} get {shlex.quote(instance)} >/dev/null 2>&1"
    machine.wait_until_succeeds(command, timeout=timeout)


def wait_no_kernels(timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not kernel_instances():
            return
        time.sleep(0.1)
    raise AssertionError(f"kernels remained: {kernel_instances()}")


def destroy_executor(instance):
    if backend == "docker":
        machine.succeed(f"docker kill {shlex.quote(instance)} >/dev/null 2>&1 || true")
    else:
        machine.succeed(
            f"{admin} -n familiar delete {shlex.quote(instance)} "
            "--grace-period=0 --force --wait=false >/dev/null 2>&1 || true"
        )


def parse_kube_memory(text):
    value = str(text)
    for suffix, multiplier in (
        ("Ki", 1024),
        ("Mi", 1024**2),
        ("Gi", 1024**3),
        ("k", 1000),
        ("M", 1000**2),
        ("G", 1000**3),
    ):
        if value.endswith(suffix):
            return int(float(value[: -len(suffix)]) * multiplier)
    return int(value)


def instance_labels(instance):
    if backend == "docker":
        observed = inspect_instance(instance)
        return observed.get("Config", {}).get("Labels") or {}
    return inspect_instance(instance).get("metadata", {}).get("labels") or {}


def assert_isolation(instance):
    labels = instance_labels(instance)
    assert labels.get("grimoire.managed") == "true", labels
    assert labels.get("grimoire.deployment") == "external-test", labels
    assert re.fullmatch(r"[0-9a-f]{32}", labels.get("grimoire.instance", "")), labels
    assert re.fullmatch(r"[0-9a-f]{32}", labels.get("grimoire.kernel", "")), labels
    assert re.fullmatch(r"\d+", labels.get("grimoire.generation", "")), labels
    assert re.fullmatch(r"[0-9a-f]{16}", labels.get("grimoire.owner", "")), labels
    if backend == "docker":
        observed = inspect_instance(instance)
        host = observed["HostConfig"]
        assert host["NetworkMode"] == "none"
        assert host["ReadonlyRootfs"] is True
        assert not observed["Mounts"]
        assert host["Memory"] == MEMORY_BYTES, host["Memory"]
        assert host["MemorySwap"] == MEMORY_BYTES, host["MemorySwap"]
        assert host["PidsLimit"] == 64, host["PidsLimit"]
        assert int(host.get("NanoCpus") or 0) > 0
        assert observed["Config"]["User"].split(":")[0] == "10001"
        env = observed["Config"].get("Env") or []
        assert not any("DSH_LOCAL_API_KEY" in value for value in env), env
        assert observed["State"]["Running"] is True
        return
    pod = inspect_instance(instance)
    spec = pod["spec"]
    container = spec["containers"][0]
    assert len(spec["containers"]) == 1
    assert spec.get("restartPolicy") == "Never"
    assert spec.get("automountServiceAccountToken") is False
    assert spec.get("enableServiceLinks") is False
    # The API omits hostNetwork when the Pod uses its own network namespace.
    assert spec.get("hostNetwork", False) is False
    assert spec.get("nodeName") and pod["status"]["phase"] == "Running"
    assert container.get("stdin") is True and container.get("stdinOnce") is True
    assert container.get("imagePullPolicy") == "Never"
    security = container["securityContext"]
    assert security.get("runAsNonRoot") is True
    assert security.get("readOnlyRootFilesystem") is True
    assert security.get("allowPrivilegeEscalation") is False
    assert "ALL" in security.get("capabilities", {}).get("drop", [])
    assert security.get("seccompProfile", {}).get("type") == "RuntimeDefault"
    resources = container["resources"]
    assert parse_kube_memory(resources["limits"]["memory"]) == MEMORY_BYTES
    assert parse_kube_memory(resources["requests"]["memory"]) == MEMORY_BYTES
    assert float(str(resources["limits"]["cpu"]).rstrip("m")) > 0
    assert "--stdio-isolated" in container.get("args", [])
    assert str(MEMORY_BYTES) in container.get("args", [])
    volumes = spec.get("volumes") or []
    assert len(volumes) == 1
    assert volumes[0].get("emptyDir", {}).get("medium") == "Memory"
    for volume in volumes:
        assert not any(
            key in volume
            for key in ("hostPath", "projected", "secret", "configMap", "persistentVolumeClaim")
        ), volume


def proc_status(pid):
    text = machine.succeed(f"cat /proc/{pid}/status")
    fields = {}
    for line in text.splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            fields[key.strip()] = value.strip()
    return fields


def proc_cmdline(pid):
    return machine.succeed(f"tr '\\0' ' ' < /proc/{pid}/cmdline")


def proc_environ(pid):
    return machine.succeed(f"tr '\\0' '\\n' < /proc/{pid}/environ")


def kernel_processes():
    out = machine.succeed("ps -eo pid=,comm=,args=")
    matches = []
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 2:
            continue
        args = parts[2] if len(parts) > 2 else ""
        if parts[1].startswith("familiar-kernel") and "--stdio-isolated" in args:
            matches.append(int(parts[0]))
    return matches


def memory_of(pid):
    status = proc_status(pid)
    rss = int(status["VmRSS"].split()[0]) * 1024
    peak = int(status["VmHWM"].split()[0]) * 1024
    return rss, peak


def lease_records():
    out = machine.succeed(f"ls {INSTANCE_DIR} 2>/dev/null || true")
    rows = []
    for name in out.split():
        if re.fullmatch(r"[0-9a-f]{32}\.json", name):
            record = json.loads(machine.succeed(f"cat {INSTANCE_DIR}/{name}"))
            rows.append((name, record))
    return rows


def expected_scope():
    if backend == "docker":
        parts = ["docker", "unix:///run/docker.sock"]
    else:
        parts = ["kubernetes", "/run/familiar/client.json", "executor", "familiar"]
    encoded = json.dumps(parts, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def journal_session_id(unit="operator"):
    text = machine.succeed(f"journalctl -u {unit} -o cat --no-pager")
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except Exception:
            continue
        if (
            isinstance(event, dict)
            and event.get("type") == "session"
            and isinstance(event.get("sessionId"), str)
        ):
            return event["sessionId"]
    raise AssertionError(f"no session event in journal for {unit}")


def committed_effect(marker):
    if backend == "docker":
        command = f"grep -r -a -q '{marker}' /var/lib/operator"
    else:
        query = (
            "SELECT count(*) FROM dsh_scribe.kv_records WHERE deployment='external-test' "
            f"AND domain='grimoire_files' AND value::text LIKE '%{marker}%'"
        )
        command = f"runuser -u operator -- psql -XAtc {shlex.quote(query)} | grep -qx 1"
    machine.wait_until_succeeds(command, timeout=60)

CRASH_CODE = """
const g = target('global');
let n = 0;
try {
  const t = await g.fs.readFile({ path: 'skills/effect/crash.txt' });
  n = Number(String(t).replace('CRASH-', ''));
} catch (error) {}
n += 1;
await g.fs.writeFile({ path: 'skills/effect/crash.txt', content: 'CRASH-' + n });
const until = Date.now() + 15000;
while (Date.now() < until) {}
return 'must-not-finish:' + n;
"""

RECOVER_CODE = """
const g = target('global');
const t = await g.fs.readFile({ path: 'skills/effect/crash.txt' });
return 'recovered:' + t + '/' + (typeof count);
"""

REPLAY_CODE = """
const g = target('global');
let n = 0;
try {
  const t = await g.fs.readFile({ path: 'skills/effect/replay.txt' });
  n = Number(String(t).replace('EXEC-ONCE-', ''));
} catch (error) {}
n += 1;
await g.fs.writeFile({ path: 'skills/effect/replay.txt', content: 'EXEC-ONCE-' + n });
const until = Date.now() + 60000;
while (Date.now() < until) {}
return 'must-not-finish-replay:' + n;
"""

REPLAY_READ_CODE = """
const g = target('global');
const t = await g.fs.readFile({ path: 'skills/effect/replay.txt' });
return 'replay-file:' + t;
"""

external_steps = [
    cell_step("let count = 40; const readCount = () => count; return 'allocated:' + count", "cold"),
    cell_step("count += 2; return 'reused:' + readCount()", "warm"),
    cell_step(
        "count += 5; const until = Date.now() + 4000; while (Date.now() < until) {} "
        "return 'handoff:' + count",
        "handoff",
        wait_ms=50,
    ),
    cell_step("return 'queued:' + count + '/read=' + readCount()", "queued"),
    cell_step("return [typeof process, typeof require, typeof fetch].join(',')", "isolation"),
    cell_step("return 'must-not-run-unconfirmed'", "retry-reset", reset=True),
    cell_step("return 'after-retry:' + (typeof count)", "retry-ok"),
    cell_step(CRASH_CODE, "crash-active"),
    cell_step(RECOVER_CODE, "recover", reset=True),
    text_step("External executor complete", "cleanup"),
    cell_step(REPLAY_CODE, "restart-crash"),
    cell_step(REPLAY_READ_CODE, "restart-resume"),
    text_step("External executor restarted and cleaned", "restart-cleanup"),
]

start_provider(43120, {"steps": external_steps}, EVENTS, GATE, "/tmp/executor-provider.err")
machine.succeed("systemctl start operator")

wait_ready("cold")
assert kernel_instances() == []
machine.fail("systemctl start operator-second")
machine.wait_until_succeeds(
    "journalctl -u operator-second -o cat --no-pager | grep -q 'already in use'", timeout=15
)
machine.succeed("systemctl reset-failed operator-second >/dev/null 2>&1 || true")

t_cold_release = time.monotonic()
release("cold")
cold_instance = wait_one_kernel_ready(timeout=180)
t_cold_ready = time.monotonic()
samples["cold_schedule_seconds"] = round(t_cold_ready - t_cold_release, 3)
wait_ready("warm")
t_warm_arrival = time.monotonic()
samples["cold_total_seconds"] = round(t_warm_arrival - t_cold_release, 3)
assert kernel_instances() == [cold_instance]
row = last_request(EVENTS, 1)
assert "allocated:40" in row["last_tool"], row["last_tool"][:500]
assert_isolation(cold_instance)
pids = kernel_processes()
assert len(pids) == 1, pids
rss, peak = memory_of(pids[0])
samples["memory_limit_bytes"] = MEMORY_BYTES
samples["memory_rss_bytes"] = rss
samples["memory_peak_bytes"] = peak
assert 0 < rss <= MEMORY_BYTES and peak <= MEMORY_BYTES

t_warm_release = time.monotonic()
release("warm")
wait_ready("handoff")
t_handoff_arrival = time.monotonic()
samples["warm_total_seconds"] = round(t_handoff_arrival - t_warm_release, 3)
assert kernel_instances() == [cold_instance]
row = last_request(EVENTS, 2)
assert "reused:42" in row["last_tool"], row["last_tool"][:500]

t_handoff_release = time.monotonic()
release("handoff")
wait_ready("queued")
t_queued_arrival = time.monotonic()
samples["handoff_to_queued_request_seconds"] = round(t_queued_arrival - t_handoff_release, 3)
assert t_queued_arrival - t_handoff_release < 2.5, "handoff did not return promptly"
assert kernel_instances() == [cold_instance]
row = last_request(EVENTS, 3)
assert "code_mode running" in row["last_tool"], row["last_tool"][:500]
assert "handoff:" not in row["last_tool"]

t_queued_release = time.monotonic()
release("queued")
wait_ready("isolation")
t_isolation_arrival = time.monotonic()
samples["queued_wait_seconds"] = round(t_isolation_arrival - t_queued_release, 3)
assert t_isolation_arrival - t_queued_release >= 1.5, "queued cell did not wait behind handoff"
assert kernel_instances() == [cold_instance], "queued handoff created another kernel"
row = last_request(EVENTS, 4)
assert "queued:47/read=47" in row["last_tool"], row["last_tool"][:500]

t_isolation_release = time.monotonic()
release("isolation")
wait_ready("retry-reset")
row = last_request(EVENTS, 5)
assert "undefined,undefined,undefined" in row["last_tool"], row["last_tool"][:500]
assert kernel_instances() == [cold_instance]

if backend == "docker":
    # --rm may otherwise delete it on stdin EOF before we can observe the
    # failed cleanup. Hold this actual container until the next forced removal.
    machine.succeed(f"docker pause {shlex.quote(cold_instance)}")
    docker_socket_mode = machine.succeed("stat -c %a /run/docker.sock").strip()
    machine.succeed("chmod 000 /run/docker.sock")
else:
    machine.succeed(f"{ns} delete rolebinding executor")
    machine.wait_until_succeeds(
        f"! {client} auth can-i delete pods --namespace familiar", timeout=20
    )
release("retry-reset")
wait_ready("retry-ok")
row = last_request(EVENTS, 6)
assert "overloaded" in row["last_tool"] and "not confirmed" in row["last_tool"], row["last_tool"][:800]
assert "must-not-run-unconfirmed" not in row["last_tool"]
assert kernel_instances() == [cold_instance], "unconfirmed cleanup must keep the old resource"

if backend == "docker":
    machine.succeed(f"chmod {docker_socket_mode} /run/docker.sock")
else:
    machine.succeed(
        f"{ns} create rolebinding executor --role=executor --serviceaccount=familiar:controller"
    )
    machine.wait_until_succeeds(
        f"{client} auth can-i delete pods --namespace familiar", timeout=20
    )
    machine.wait_until_succeeds(
        f"{client} auth can-i get pods --namespace familiar", timeout=20
    )
t_retry_release = time.monotonic()
release("retry-ok")
wait_ready("crash-active")
t_crash_arrival = time.monotonic()
samples["retry_handoff_seconds"] = round(t_crash_arrival - t_retry_release, 3)
row = last_request(EVENTS, 7)
assert "after-retry:undefined" in row["last_tool"], row["last_tool"][:800]
assert "must-not-run-unconfirmed" not in row["last_tool"]
current = kernel_instances()
assert len(current) == 1, current
after_retry_instance = current[0]
assert after_retry_instance != cold_instance, "retry must create a new immutable kernel"
assert not instance_exists(cold_instance)
assert_isolation(after_retry_instance)

release("crash-active")
committed_effect("CRASH-1")
assert instance_exists(after_retry_instance)
destroy_executor(after_retry_instance)
wait_ready("recover")
row = last_request(EVENTS, 8)
assert "code_mode_crash" in row["last_tool"], row["last_tool"][:800]
assert "must-not-finish" not in row["last_tool"]
notice_text = "\n".join(row.get("user_tail", []))
assert "Code Mode kernel lost" in notice_text, notice_text[-1200:]
assert "do not replay side effects" in notice_text, notice_text[-1200:]
wait_instance_gone(after_retry_instance, timeout=60)

release("recover")
wait_ready("cleanup")
row = last_request(EVENTS, 9)
assert "recovered:CRASH-1/undefined" in row["last_tool"], row["last_tool"][:800]
current = kernel_instances()
assert len(current) == 1, current
recovered_instance = current[0]
assert recovered_instance != after_retry_instance
assert_isolation(recovered_instance)
assert not instance_exists(after_retry_instance)

t_cleanup_release = time.monotonic()
release("cleanup")
wait_service_exit("operator")
wait_no_kernels(timeout=60)
samples["cleanup_seconds"] = round(time.monotonic() - t_cleanup_release, 3)

main_rows = provider_requests(EVENTS)
assert [row["request"] for row in main_rows] == list(range(10)), main_rows
assert all("code_mode" in row["tool_names"] for row in main_rows)
expected = {
    1: "allocated:40",
    2: "reused:42",
    3: "code_mode running",
    4: "queued:47/read=47",
    5: "undefined,undefined,undefined",
    6: "not confirmed",
    7: "after-retry:undefined",
    8: "code_mode_crash",
    9: "recovered:CRASH-1/undefined",
}
for index, needle in expected.items():
    assert needle in main_rows[index]["last_tool"], (index, main_rows[index]["last_tool"][:800])

# Resume the same durable session and crash the controller while a submitted
# cell is actively running after its host-side effect.
session_id = journal_session_id("operator")
write_operator_text("/var/lib/operator/.session-id", session_id)
machine.succeed("systemctl reset-failed operator >/dev/null 2>&1 || true")
machine.succeed("systemctl start operator")
wait_ready("restart-crash")
assert kernel_instances() == []
release("restart-crash")
committed_effect("EXEC-ONCE-1")
run2_instance = wait_one_kernel_ready(timeout=60)
assert kernel_instances() == [run2_instance]
machine.succeed("systemctl kill -s KILL operator")
machine.wait_until_succeeds("! systemctl is-active --quiet operator", timeout=30)
assert instance_exists(run2_instance), "orphaned kernel disappeared without cleanup"

records = lease_records()
dead_records = [row for row in records if row[1].get("deployment") == "external-test"]
assert len(dead_records) == 1, dead_records
old_lease_name, old_lease = dead_records[0]
dead_instance = old_lease["instanceId"]
assert re.fullmatch(r"[0-9a-f]{32}", dead_instance)
assert old_lease.get("scope") == expected_scope(), old_lease
assert old_lease.get("version") == 1, old_lease
assert instance_labels(run2_instance).get("grimoire.instance") == dead_instance

decoys = []
if backend == "docker":
    def docker_decoy(name, labels):
        label_args = ""
        for key, value in labels.items():
            label_args += f" --label {key}={value}"
        decoy_id = machine.succeed(
            f"docker create --pull=never --network none --name {name}{label_args} "
            f"{shlex.quote(image_ref)}"
        ).strip()
        excluded_instances.add(decoy_id)
        return {"kind": "docker", "id": decoy_id, "name": name}

    decoys.append(
        docker_decoy(
            "keep-other-deploy",
            {
                "grimoire.managed": "true",
                "grimoire.deployment": "other-deployment",
                "grimoire.instance": dead_instance,
                "grimoire.kernel": "a" * 32,
                "grimoire.generation": "1",
                "grimoire.owner": "1" * 16,
            },
        )
    )
    decoys.append(
        docker_decoy(
            "keep-other-instance",
            {
                "grimoire.managed": "true",
                "grimoire.deployment": "external-test",
                "grimoire.instance": "9" * 32,
                "grimoire.kernel": "b" * 32,
                "grimoire.generation": "1",
                "grimoire.owner": "2" * 16,
            },
        )
    )
    decoys.append(docker_decoy("keep-unlabeled", {}))
else:
    def kube_decoy(name, namespace, labels):
        pod = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": name, "namespace": namespace},
            "spec": {
                "restartPolicy": "Never",
                "automountServiceAccountToken": False,
                "enableServiceLinks": False,
                "hostNetwork": False,
                "nodeSelector": {"kubernetes.io/os": "never-schedule-decoy"},
                "containers": [
                    {
                        "name": "decoy",
                        "image": image_ref,
                        "imagePullPolicy": "Never",
                        "args": ["--stdio-isolated", "--memory-bytes", str(MEMORY_BYTES)],
                        "securityContext": {
                            "allowPrivilegeEscalation": False,
                            "readOnlyRootFilesystem": True,
                            "runAsNonRoot": True,
                            "capabilities": {"drop": ["ALL"]},
                            "seccompProfile": {"type": "RuntimeDefault"},
                        },
                    }
                ],
            },
        }
        if labels:
            pod["metadata"]["labels"] = labels
        machine.succeed(
            f"{admin} -n {namespace} apply -f - <<'EOF'\n{json.dumps(pod)}\nEOF"
        )
        if namespace == "familiar":
            excluded_instances.add(f"pod/{name}")
        return {"kind": "kubernetes", "namespace": namespace, "name": name}

    decoys.append(
        kube_decoy(
            "grimoire-kernel-" + "a" * 32,
            "other",
            {
                "grimoire.managed": "true",
                "grimoire.deployment": "external-test",
                "grimoire.instance": dead_instance,
                "grimoire.kernel": "a" * 32,
                "grimoire.generation": "1",
                "grimoire.owner": "1" * 16,
            },
        )
    )
    decoys.append(
        kube_decoy(
            "grimoire-kernel-" + "b" * 32,
            "familiar",
            {
                "grimoire.managed": "true",
                "grimoire.deployment": "other-deployment",
                "grimoire.instance": dead_instance,
                "grimoire.kernel": "b" * 32,
                "grimoire.generation": "1",
                "grimoire.owner": "2" * 16,
            },
        )
    )
    decoys.append(
        kube_decoy(
            "grimoire-kernel-" + "c" * 32,
            "familiar",
            {
                "grimoire.managed": "true",
                "grimoire.deployment": "external-test",
                "grimoire.instance": "9" * 32,
                "grimoire.kernel": "c" * 32,
                "grimoire.generation": "1",
                "grimoire.owner": "3" * 16,
            },
        )
    )
    decoys.append(kube_decoy("keep-unlabeled", "familiar", {}))


def decoy_present(decoy):
    if decoy["kind"] == "docker":
        status, _ = machine.execute(
            f"docker inspect {shlex.quote(decoy['id'])} >/dev/null 2>&1"
        )
        return status == 0
    status, _ = machine.execute(
        f"{admin} -n {decoy['namespace']} get pod {shlex.quote(decoy['name'])} "
        "-o name >/dev/null 2>&1"
    )
    return status == 0


assert all(decoy_present(decoy) for decoy in decoys)
if backend == "kubernetes":
    # Restore this exact session without its disposable history cache.
    machine.succeed("systemctl stop history-cache")
    machine.succeed("test ! -d /var/lib/operator/sessions")
    query = "SELECT session_id FROM dsh_scribe.sessions WHERE deployment='external-test' AND event_count>0"
    ids = machine.succeed(f"runuser -u operator -- psql -XAtc {shlex.quote(query)}").splitlines()
    assert session_id in [json.loads(value) for value in ids], ids

machine.succeed("systemctl reset-failed operator >/dev/null 2>&1 || true")
machine.succeed("systemctl start operator")
wait_ready("restart-resume")
row = last_request(EVENTS, 11)
notice_text = "\n".join(row.get("user_tail", []))
assert "Code Mode kernel lost" in notice_text, notice_text[-1500:]
assert "do not replay side effects" in notice_text, notice_text[-1500:]
assert not instance_exists(run2_instance), "startup sweep did not remove the dead orphan"
assert kernel_instances() == [], f"new activation created a kernel before a cell: {kernel_instances()}"
for decoy in decoys:
    assert decoy_present(decoy), f"startup sweep removed off-target resource {decoy}"
assert old_lease_name not in [name for name, _ in lease_records()]

release("restart-resume")
wait_ready("restart-cleanup")
row = last_request(EVENTS, 12)
assert "replay-file:EXEC-ONCE-1" in row["last_tool"], row["last_tool"][:800]
assert "EXEC-ONCE-2" not in row["last_tool"]
current = kernel_instances()
assert len(current) == 1, current
run3_instance = current[0]
assert run3_instance != run2_instance
assert_isolation(run3_instance)
for decoy in decoys:
    assert decoy_present(decoy), f"normal cell cleanup removed off-target resource {decoy}"

t_restart_cleanup_release = time.monotonic()
release("restart-cleanup")
wait_service_exit("operator")
wait_no_kernels(timeout=60)
samples["restart_cleanup_seconds"] = round(time.monotonic() - t_restart_cleanup_release, 3)
for decoy in decoys:
    assert decoy_present(decoy), f"service exit removed off-target resource {decoy}"

for decoy in decoys:
    if decoy["kind"] == "docker":
        machine.succeed(f"docker rm -f {shlex.quote(decoy['id'])} >/dev/null 2>&1 || true")
    else:
        machine.succeed(
            f"{admin} -n {decoy['namespace']} delete pod {shlex.quote(decoy['name'])} "
            "--grace-period=0 --force --ignore-not-found=true --wait=true >/dev/null 2>&1 || true"
        )
machine.wait_until_succeeds(f"test -z \"$({list_instances})\"", timeout=30)
all_rows = provider_requests(EVENTS)
assert [row["request"] for row in all_rows] == list(range(13)), all_rows
assert "replay-file:EXEC-ONCE-1" in all_rows[12]["last_tool"]
stop_provider(43120)

# Local stdio uses the same packaged controller, provider harness, timing,
# memory and cleanup sampling without a second container or cluster.
local_steps = [
    cell_step(
        "let count = 10; const readCount = () => count; return 'local-allocated:' + count",
        "local-cold",
    ),
    cell_step(
        "count += 3; return 'local-reused:' + count + '/read=' + readCount()", "local-warm"
    ),
    cell_step(
        "count += 5; const until = Date.now() + 4000; while (Date.now() < until) {} "
        "return 'local-handoff:' + count",
        "local-handoff",
        wait_ms=50,
    ),
    cell_step("return 'local-queued:' + count", "local-queued"),
    cell_step("return [typeof process, typeof require, typeof fetch].join(',')", "local-isolation"),
    text_step("Local stdio executor complete", "local-cleanup"),
]
start_provider(43121, {"steps": local_steps}, LOCAL_EVENTS, LOCAL_GATE, "/tmp/local-provider.err")
machine.succeed("systemctl start operator-local")
local_samples = {"backend": "local-stdio"}

wait_ready("local-cold", "operator-local")
assert kernel_processes() == []
t_local_cold_release = time.monotonic()
release("local-cold")


def wait_local_process(timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        current = kernel_processes()
        if len(current) == 1:
            return current[0]
        if len(current) > 1:
            raise AssertionError(f"multiple local kernels: {current}")
        time.sleep(0.1)
    raise AssertionError("local kernel process did not start")


local_pid = wait_local_process(timeout=60)
local_samples["cold_schedule_seconds"] = round(time.monotonic() - t_local_cold_release, 3)
wait_ready("local-warm", "operator-local")
local_samples["cold_total_seconds"] = round(time.monotonic() - t_local_cold_release, 3)
row = last_request(LOCAL_EVENTS, 1)
assert "local-allocated:10" in row["last_tool"], row["last_tool"][:500]
assert kernel_processes() == [local_pid]
status = proc_status(local_pid)
operator_uid = machine.succeed("id -u operator").strip()
assert status["Uid"].split()[0] == operator_uid, status["Uid"]
assert status.get("Seccomp") == "2", status.get("Seccomp")
assert status.get("NoNewPrivs") == "1", status.get("NoNewPrivs")
cmdline = proc_cmdline(local_pid)
assert "--stdio-isolated" in cmdline and "--memory-bytes" in cmdline, cmdline
assert str(MEMORY_BYTES) in cmdline, cmdline
environment = proc_environ(local_pid)
assert "DSH_LOCAL_API_KEY" not in environment
assert "GRIMOIRE_CONFIG" not in environment
assert "DSH_HOME" not in environment
rss, peak = memory_of(local_pid)
local_samples["memory_limit_bytes"] = MEMORY_BYTES
local_samples["memory_rss_bytes"] = rss
local_samples["memory_peak_bytes"] = peak
assert 0 < rss <= MEMORY_BYTES and peak <= MEMORY_BYTES

t_local_warm_release = time.monotonic()
release("local-warm")
wait_ready("local-handoff", "operator-local")
local_samples["warm_total_seconds"] = round(time.monotonic() - t_local_warm_release, 3)
row = last_request(LOCAL_EVENTS, 2)
assert "local-reused:13/read=13" in row["last_tool"], row["last_tool"][:500]
assert kernel_processes() == [local_pid]

t_local_handoff_release = time.monotonic()
release("local-handoff")
wait_ready("local-queued", "operator-local")
t_local_queued_arrival = time.monotonic()
local_samples["handoff_to_queued_request_seconds"] = round(
    t_local_queued_arrival - t_local_handoff_release, 3
)
assert t_local_queued_arrival - t_local_handoff_release < 2.5
row = last_request(LOCAL_EVENTS, 3)
assert "code_mode running" in row["last_tool"], row["last_tool"][:500]
assert kernel_processes() == [local_pid]

t_local_queued_release = time.monotonic()
release("local-queued")
wait_ready("local-isolation", "operator-local")
t_local_isolation_arrival = time.monotonic()
local_samples["queued_wait_seconds"] = round(
    t_local_isolation_arrival - t_local_queued_release, 3
)
assert t_local_isolation_arrival - t_local_queued_release >= 1.5
row = last_request(LOCAL_EVENTS, 4)
assert "local-queued:18" in row["last_tool"], row["last_tool"][:500]
assert kernel_processes() == [local_pid]

t_local_isolation_release = time.monotonic()
release("local-isolation")
wait_ready("local-cleanup", "operator-local")
row = last_request(LOCAL_EVENTS, 5)
assert "undefined,undefined,undefined" in row["last_tool"], row["last_tool"][:500]
assert kernel_processes() == [local_pid]

t_local_cleanup_release = time.monotonic()
release("local-cleanup")
wait_service_exit("operator-local")


def wait_local_process_gone(timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not kernel_processes():
            return
        time.sleep(0.1)
    raise AssertionError(f"local kernel process remained: {kernel_processes()}")


wait_local_process_gone(timeout=30)
local_samples["cleanup_seconds"] = round(time.monotonic() - t_local_cleanup_release, 3)
local_rows = provider_requests(LOCAL_EVENTS)
assert [row["request"] for row in local_rows] == list(range(6)), local_rows
for index, needle in {
    1: "local-allocated:10",
    2: "local-reused:13/read=13",
    3: "code_mode running",
    4: "local-queued:18",
    5: "undefined,undefined,undefined",
}.items():
    assert needle in local_rows[index]["last_tool"], (index, local_rows[index]["last_tool"][:500])
samples["local_stdio"] = local_samples
stop_provider(43121)
write_text(f"/tmp/executor-samples-{backend}.json", json.dumps(samples, indent=2, sort_keys=True))
print(backend, "external executor and local stdio scenarios passed")
print("executor samples", json.dumps(samples, sort_keys=True))
