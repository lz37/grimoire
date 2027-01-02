# Local Hindsight memory lab

This opt-in `memory` devshell is for synthetic LegendLore development and acceptance on
x86-64 Linux. It does not change the default shell, `.envrc`, or your dsh profile. Entering a
shell does not fetch models, start services, or claim GPU memory. The built-in text memory mode
needs none of this setup.

## Prepare once, then run offline

Run the commands from the checkout root as your regular user. You need unprivileged Linux user
namespaces and a working NVIDIA driver with the CUDA device nodes accessible to your user. The
first command can fetch or build the pinned Nix toolchain. Allow at least 6 GB for model files,
plus space for the Nix closure and Python wheels.

```sh
nix develop --impure .#memory -c memory-lab prepare
nix develop --offline --impure .#memory -c memory-lab enter
```

`prepare` fetches only public assets. PostgreSQL 17 with pgvector, CUDA llama.cpp, and Python
come from the existing `flake.lock`. Hindsight uses the pinned 1.3.0 slim wheel with its ONNX
extra and hashed dependencies exported from the immutable [upstream release lock][hindsight-lock].
The [model lock][model-lock] specifies immutable model revisions and exact file identities: Qwen3
8B Q4_K_M (GGUF), multilingual E5-small (ONNX + tokenizer), and hs-rerank-1 (ONNX + tokenizer).
Preparation reuses files that match the lock; you can populate the exact `assets/models/` layout
from a previously prepared lab. It does not consult your Python or Hugging Face caches, start
services, or run a model. If you keep the assets elsewhere, pass `--root /absolute/private-directory`
before `prepare`, `enter`, or `clean`; use the same root for the steps in a run. The default is
`/var/tmp/grimoire-memory-lab-$(id -u)`.

`enter` starts a private shell, not the services. The lab has its own mount, PID and loopback-only
network namespaces, a temporary HOME and working directory, read-only tool/model inputs, and
private writable data. No listener is available from the host, and the launcher never joins the
host network or uses a host gateway. It does not mount the repository root, host HOME, or host
`.env`; Hindsight's entry-point dotenv loading is also disabled. Service processes do not inherit
provider credentials, proxies, or your command search path. Rootless sandbox setup failing is a
hard error, not a reason to run the stack outside the sandbox.

## Start, inspect, stop

Run these **inside** the lab. Exiting the foreground lab stops its services and leaves data in
`<lab-root>/runtime`. You can also use `enter -- <command> [args...]` to run a client and automatically
tear down after it exits.

```sh
memory-lab isolation           # The sole interface is lo; there is no non-loopback IPv4 route.
memory-lab device              # Report available CUDA devices and their free memory; no model load.
memory-lab start
memory-lab health
memory-lab stop
```

Inside the lab, Hindsight listens on `127.0.0.1:58888`, llama-server on `127.0.0.1:58080`, and
PostgreSQL on `127.0.0.1:55432`. A busy port in the lab is an error. Host ports with the same
numbers are unrelated. `start` checks all required assets before starting PostgreSQL; it cannot
fetch a missing file. For a nonstandard NVIDIA driver installation, pass `--driver-dir /absolute/path`
to `enter` (directory containing `libcuda.so.1`). If the driver or CUDA0 is unavailable, or the model
cannot fit, the lab reports the failing stage. It won't retry on CPU or another machine.

Hindsight runs one API process with its embedded background worker. The default, extraction and
consolidation LLM all use the same local llama-server; it runs one slot, a 32k context and no thinking.
Embedding and reranking run on CPU. The lab enables observations but does not provision vision or
scheduled mental models. `health` checks the actual lab-owned listeners, Hindsight's database readiness
and llama-server's loaded model identity, not successful model output. Check `/lab/logs/` for startup
failures and GPU offload details. For accepted live runs, capture repeated `device` readings and the
model's `/metrics` inside the lab; a single free-memory reading is not peak VRAM evidence. A readiness
pass alone does not establish structured extraction, consolidation, or real reranking.

## Lab storage constraints

This lab owns its entire `memory_lab` PostgreSQL database. Before the API binds or the worker
starts, the launcher runs the pinned Hindsight migrations, then installs and validates the
[lab SQL][scope-guard] and runs a rolled-back synthetic rejection and cleanup corpus. On `start`
and `restore hindsight`, it revalidates all existing live rows and their sources. An unsafe old
row or a failed corpus prevents the API from starting; see `/lab/logs/scope-guard.log`. The
constraints do not silently repair or delete existing data. Old synthetic rows with incompatible
scopes require a fresh lab root or explicit cleanup.

Source documents and chunks cannot store raw text. Facts may carry several semantic tags (`global`,
`node:…`, `project:…`) plus labels such as `harness:grimoire` and `protocol:legendlore:v1`. Explicit
consolidation scopes must list each semantic tag separately, never the harness or protocol label.
An observation carries only semantic tags, and each source must be a live fact in the same bank
that carries all of those tags. Facts can carry additional tags, and tag order does not change a
row's scope. Banks and tag membership are immutable. A transaction can remove an observation and
its sources together; it cannot leave dangling evidence behind. These checks are specific to the
lab database; do not assume them for an arbitrary or shared Hindsight bank.

## Inference evidence and faults

`memory-lab evidence` prints local JSON with `calls` and `elapsed_ns` for each of `embedding`
and `rerank`. It counts completed CPU ONNX Runtime forwards for the two locked graphs, not HTTP
requests or code-path entry. The counters cover the current lab session and exclude API startup
validation, including restarts. `/lab/logs/onnx-*.ndjson` holds the underlying graph, execution
provider and duration receipts; no text, tokens, embeddings, or scores are recorded. Take before
and after snapshots around an authorized synthetic retain/recall case. A case that does not
increase the reranking count is not evidence that reranking ran.

To deliberately stop **only** the tracked model process, use `memory-lab fault model`; use
`memory-lab restore model` to load it again. `fault hindsight` and `restore hindsight` let you exercise
explicit service-unavailability failures and recovery without resetting PostgreSQL; there is no
local fallback. These faults deliberately kill the process; normal `stop` is graceful. `health` must
report unhealthy while a service is down. To exercise missing
weights, use `enter --empty-models -- memory-lab start`. Keep both cases separate from any live test
verdict. To delete all scratch runtime data and logs (including the lab dsh home), exit the lab and run
`nix develop --offline --impure .#memory -c memory-lab clean`. This keeps the prepared assets and
refuses any runtime directory that the launcher did not mark when creating it. Runtime and asset
mounts must use real, private lab directories, not symlinks.

## Use dsh and the harnesses

Build the real product once from the [default development environment][build-guide]; the lab does not
install workspace dependencies or rebuild them. Then use `enter --checkout` to mount selected built
packages, their installed dependencies, and program inputs read-only under `/checkout`. It does not
mount `.git`, the project's env files, or old artifacts. Node and the pinned dsh executable are
available inside; the built weaved is at `/checkout/target/debug/weaved`. New E2E and benchmark evidence
is written to `/lab/evidence`, not to the project. If you want to stage other synthetic inputs, pass
`--fixture /absolute/path` with a directory containing _only_ the test inputs to mount at `/fixture`.
A self-contained built dsh-grimoire package at `/fixture/plugin` can also be used without `--checkout`.

```sh
nix develop --offline --impure .#memory -c memory-lab enter --checkout
# Inside the lab:
memory-lab start
memory-lab dsh -- --dump-config                  # Inspect the generated, synthetic dsh profile.
node /checkout/e2e/src/bin/mode.ts s1-fs-cycle    # Example focused scripted-provider scenario.
```

`memory-lab dsh -- ...` selects the private `memory-lab` profile in `/lab/dsh-home`. It uses the
`legend-lab` Hindsight bank and the local model only; external memory has no
local fallback. Except for `--dump-config`, the launcher
requires the lab-owned listeners to be healthy before starting dsh. A prompt can invoke real
inference; only do so within the current acceptance authorization. The reference URLs available to
trusted harness scripts are `GRIMOIRE_MEMORY_URL`, `GRIMOIRE_MEMORY_MODEL_URL` and
`GRIMOIRE_MEMORY_MODEL`. Do not invoke a gateway-based suite expecting it to switch to the local
model. Use the memory benchmark's scripted dsh driver with the real loopback Hindsight service:

```sh
runtime=$(nix build --impure --no-link --print-out-paths --file benchmark/runtime.nix)
nix develop --offline --impure .#memory -c memory-lab enter --checkout --bench-runtime "$runtime"
# Inside the lab (Hindsight runs real local inference for the synthetic seeds):
memory-lab start
cd /checkout
node benchmark/src/run.ts memory --cases=explore --arms=off,text,hindsight-real \
  --hindsight="$GRIMOIRE_MEMORY_URL" --bank=grimoire-bench
```

The launcher sets `BENCH_RUNTIME` and supplies the exact closure required by the nested node
sandbox, not the host Nix daemon. Omitting `--hindsight` and `--bank` selects offline contract/fault
coverage rather than a real Hindsight arm. The current arms are `off`, `text`,
`hindsight-contract`, `hindsight-fault`, `hindsight-durable` and `hindsight-real`; the retired
`fallback` arm does not exist. `hindsight-fault` checks explicit failure without fallback,
`hindsight-durable` checks pending durable delivery without a local copy, and `hindsight-real` is the
only real-service arm. Do not mix results from different evidence classes.

Run the no-inference boundary checks after the Nix environment is prepared:

```sh
nix develop --offline --impure .#memory -c python3.13 -B scripts/memory-lab/check.py
```

The checks use a disposable root and a host loopback sentinel, not prepared models, real credentials,
or personal memory. To verify dotenv precedence during an authorized cold start, put a synthetic
`HINDSIGHT_API_DATABASE_URL=postgresql://127.0.0.1:1/should-not-be-used` in `/work/.env` before
`memory-lab start`. The configured lab database must still be used. Keep local logs and transcripts
private and report only redacted evidence.

[hindsight-lock]: https://github.com/hindsightai/hindsight/blob/937886199e0e3443f41f4d8180a16b12cc95c547/uv.lock
[model-lock]: ../../scripts/memory-lab/models.toml
[scope-guard]: ../../scripts/memory-lab/scope-guard.sql
[build-guide]: testing.md#cross-process-changes
