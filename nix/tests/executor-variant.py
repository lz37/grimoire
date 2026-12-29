# Exercise refusal, recovery and job cancellation in the actual variant image,
# not the host-built controller. All engine operations stay inside the test VM.

variant_cancel_args = "/tmp/variant-cancel-args.json"
active_step = cell_step(
    "const path = 'skills/variant-' + (4 * 5) + '/SKILL.md'; "
    "try { await target('global').fs.readFile({path}); } catch {} while (true) {}",
    "variant-active",
    wait_ms=None,
)
active_step["args"]["run_in_background"] = True
variant_steps = [
    active_step,
    {
        "tool": "job_kill",
        "args_file": variant_cancel_args,
        "signal": "/tmp/variant-cancel-ready",
        "wait_for": "/tmp/variant-cancel-continue",
    },
    {
        "tool": "job_ls",
        "args": {},
        "signal": "/tmp/variant-killed-ready",
        "wait_for": "/tmp/variant-killed-continue",
    },
    cell_step(
        "let n = 20; return 'variant-image-cell:' + (n + 1)",
        "variant-cell",
    ),
    text_step("Variant image complete", "variant-cleanup"),
]
variant_events = "/tmp/variant-events"
variant_patch_file = "/etc/grimoire/controller.patch.yml"
variant_controller = "variant-controller"
start_provider(
    variant_port,
    {"steps": variant_steps},
    variant_events,
    "/tmp/variant-gate",
    "/tmp/variant-provider.err",
)


def wait_variant_signal(name):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        status, _ = machine.execute(f"test -e /tmp/{name}-ready")
        if status == 0:
            return
        if not variant_alive():
            raise AssertionError(
                f"variant controller stopped before {name}: {variant_logs(variant_controller)}"
            )
        time.sleep(0.2)
    raise AssertionError(
        f"variant controller timed out at {name}: {variant_logs(variant_controller)}"
    )


def variant_receipt(barrier, request):
    wait_variant_signal(barrier)
    return last_request(variant_events, request)["last_tool"]


if backend == "docker":
    machine.succeed("docker load -i /tmp/controller.tar >/dev/null")
    socket_gid = machine.succeed("stat -c %g /run/docker.sock").strip()
    refusal_detail = "unable to list kernel resources"

    def start_variant(name, patch):
        machine.succeed(
            f"docker run -d --pull=never --name {name} --network host "
            "--read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 "
            "--tmpfs /var/lib/grimoire:rw,uid=10001,gid=10001,mode=0700 "
            f"--group-add {socket_gid} "
            "-v /run/docker.sock:/run/docker.sock "
            f"-v {patch}:{variant_patch_file}:ro "
            f"-e GRIMOIRE_CONFIG={variant_patch_file} "
            "-e DSH_LOCAL_API_KEY=variant-only "
            f"{variant_ref} headless --json variant-image >/dev/null"
        )

    def variant_logs(name):
        return machine.succeed(f"docker logs {name} 2>&1")

    def variant_alive():
        return machine.succeed(
            f"docker inspect -f '{{{{.State.Running}}}}' {variant_controller}"
        ).strip() == "true"

    def variant_succeeded(name):
        return machine.succeed(f"timeout 120 docker wait {name}").strip() == "0"

else:
    machine.succeed("k3s ctr images import /tmp/controller.tar >/dev/null")
    variant_ns = "variant-image"
    variant_kube = f"{admin} -n {variant_ns}"
    refusal_detail = "Forbidden"
    machine.succeed(f"{admin} create namespace {variant_ns} >/dev/null")
    machine.succeed(
        f"{variant_kube} create secret generic familiar-client "
        "--from-file=client.json=/run/familiar/client.json "
        "--from-file=token=/run/familiar/token >/dev/null"
    )

    def start_variant(name, patch):
        machine.succeed(
            f"{variant_kube} create configmap {name} "
            f"--from-file=controller.patch.yml={patch} >/dev/null"
        )
        pod = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": name, "namespace": variant_ns},
            "spec": {
                "restartPolicy": "Never",
                "hostNetwork": True,
                "dnsPolicy": "Default",
                "automountServiceAccountToken": False,
                "enableServiceLinks": False,
                "securityContext": {
                    "runAsUser": 10001,
                    "runAsGroup": 10001,
                    "runAsNonRoot": True,
                    "fsGroup": 10001,
                },
                "containers": [
                    {
                        "name": "controller",
                        "image": variant_ref,
                        "imagePullPolicy": "Never",
                        "args": ["headless", "--json", "variant-image"],
                        "env": [
                            {"name": "GRIMOIRE_CONFIG", "value": variant_patch_file},
                            {"name": "DSH_LOCAL_API_KEY", "value": "variant-only"},
                        ],
                        "securityContext": {
                            "allowPrivilegeEscalation": False,
                            "readOnlyRootFilesystem": True,
                            "runAsNonRoot": True,
                            "capabilities": {"drop": ["ALL"]},
                            "seccompProfile": {"type": "RuntimeDefault"},
                        },
                        "volumeMounts": [
                            {"name": "state", "mountPath": "/var/lib/grimoire"},
                            {"name": "tmp", "mountPath": "/tmp"},
                            {
                                "name": "config",
                                "mountPath": variant_patch_file,
                                "subPath": "controller.patch.yml",
                                "readOnly": True,
                            },
                            {"name": "familiar", "mountPath": "/run/familiar", "readOnly": True},
                        ],
                    }
                ],
                "volumes": [
                    {"name": "state", "emptyDir": {}},
                    {"name": "tmp", "emptyDir": {}},
                    {"name": "config", "configMap": {"name": name, "defaultMode": 0o444}},
                    {
                        "name": "familiar",
                        "secret": {"secretName": "familiar-client", "defaultMode": 0o444},
                    },
                ],
            },
        }
        machine.succeed(f"{variant_kube} apply -f - <<'EOF'\n{json.dumps(pod)}\nEOF")

    def variant_logs(name):
        return machine.succeed(f"{variant_kube} logs {name} 2>&1")

    def variant_pod_phase(name):
        pod = json.loads(machine.succeed(f"{variant_kube} get pod {name} -o json"))
        return pod.get("status", {}).get("phase")

    def variant_alive():
        return variant_pod_phase(variant_controller) not in ("Succeeded", "Failed")

    def variant_succeeded(name):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            phase = variant_pod_phase(name)
            if phase in ("Succeeded", "Failed"):
                return phase == "Succeeded"
            time.sleep(0.5)
        raise AssertionError(f"variant pod {name} did not exit: {variant_logs(name)}")


# Keep the usable socket/kubeconfig mounted. The explicit bad socket path or
# unauthorized namespace must not fall back to another executor or a native turn.
start_variant("variant-refused", variant_refusal_patch)
assert not variant_succeeded("variant-refused"), "unavailable backend did not fail activation"
refused = variant_logs("variant-refused")
assert "Code Mode required but unavailable" in refused and refusal_detail in refused, refused[-1600:]
assert not provider_rows(variant_events), "refused activation sent a model request"
assert not kernel_instances(), "refused activation left a kernel in the usable backend"
if backend == "docker":
    machine.succeed("docker rm variant-refused >/dev/null")
else:
    assert not machine.succeed(f"{admin} -n other get pods -o name").strip()
print("packaged", backend, "variant refused an unavailable explicit backend before execution")

start_variant(variant_controller, variant_patch)
wait_variant_signal("variant-active")
release("variant-active")
running = variant_receipt("variant-cancel", 1)
reference = re.search(r'code_mode running: (\{"id":"ctl:[^"]+"\})', running)
assert reference, running[:800]
job_id = json.loads(reference.group(1))["id"]
instance = wait_one_kernel_ready(timeout=60)
resource = shlex.quote(instance)
if backend == "docker":
    kernel_log = f"docker logs {resource}"
    lookup = f"docker ps -aq --no-trunc --filter id={resource}"
else:
    kernel_log = f"{ns} logs {resource}"
    lookup = f"{ns} get {resource} --ignore-not-found -o name"
# The handoff alone is not proof of active JavaScript. Observe the read path
# computed by the live guest before asking the controller to cancel its job.
machine.wait_until_succeeds(f"{kernel_log} | grep -Fq skills/variant-20/SKILL.md", timeout=30)
assert kernel_instances() == [instance] and instance_running(instance)
write_text(variant_cancel_args, json.dumps({"id": job_id}))
release("variant-cancel")

ack = variant_receipt("variant-killed", 2)
assert f"{job_id}: cancellation-requested" in ack, ack[:800]
# Require a successful engine lookup showing the exact object gone, while the
# controller is still alive. Exiting the controller cannot pass this assertion.
machine.wait_until_succeeds(f'found="$({lookup})" && test -z "$found"', timeout=60)
assert not kernel_instances() and variant_alive()
release("variant-killed")

jobs = variant_receipt("variant-cell", 3)
assert re.search(rf"\|\s*{re.escape(job_id)}\s*\|\s*killed\s*\|\s*code_mode\s*\|", jobs), jobs[:800]
print("packaged", backend, "variant cancelled an active Code Mode job and removed its kernel")
release("variant-cell")

result = variant_receipt("variant-cleanup", 4)
assert "variant-image-cell:21" in result, result[:800]
assert_isolation(wait_one_kernel_ready(timeout=60))
rows = provider_requests(variant_events)
assert [row["request"] for row in rows] == list(range(len(variant_steps))), rows
release("variant-cleanup")

assert variant_succeeded(variant_controller), variant_logs(variant_controller)
if backend == "docker":
    machine.succeed(f"docker rm {variant_controller} >/dev/null")
else:
    print(variant_logs(variant_controller))
    machine.succeed(f"{admin} delete namespace {variant_ns} --wait=false >/dev/null")
    machine.wait_until_succeeds(
        f"! {admin} get namespace {variant_ns} >/dev/null 2>&1", timeout=60
    )

stop_provider(variant_port)
wait_no_kernels(timeout=60)
print("packaged", backend, "variant image completed a real kernel session")
