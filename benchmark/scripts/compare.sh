#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
help() {
  cat <<'EOF'
pnpm benchmark [code|cli|computer|repair|drift|impact|memory] [options]
  Default entry=baseline: offline calibration with an in-process MCP reload probe (code cli computer; repair/drift/impact opt-in).
  drift options: --seed=<non-negative integer> (default 1), --calls=serial|multi|both (default serial).
  impact option: --calls=serial|multi|both.
  --entry=paired: same-build offline paired calibration. drift and impact compare
    direct vs code_mode; cli compares direct tools vs the LSP/MCP shell command bridge.
    Select drift, impact and/or cli (default all three); --seed applies to drift.
    Uses the working tree only; no baseline build and no --calls/--live.
  memory (entry=memory, same working build, isolated fixtures; existing task scores unchanged):
    Select cases with --cases=explore,irrelevant,zero-hit,migration,isolation,compact,conflict,forgotten,history
    (default all offline; a small suite for --live) and modes with
    --arms=off,text,hindsight-contract,hindsight-fault,hindsight-durable[,hindsight-real].
    Offline default: off, text, hindsight-contract, hindsight-fault, hindsight-durable
    (when explicit real Hindsight config is supplied, hindsight-real runs instead of
    hindsight-contract). No real environment, credential or model is needed for the
    offline arms: hindsight-contract uses an owned loopback Hindsight fixture,
    hindsight-fault uses an owned loopback 503 endpoint and proves explicit failure
    without a local fallback, and hindsight-durable uses a closed loopback endpoint
    and the host's durable queue to prove a pending_sync receipt without a local copy.
    The contract arm is loopback CONTRACT EVIDENCE ONLY and is never reported as an
    intelligent result. Scripted arms never count as autonomous model behavior.
    Real intelligent-result arm requires explicit isolated local Hindsight 1.3.0:
      --hindsight=http://127.0.0.1:<port> --bank=<bank>
      (optional BENCH_MEMORY_HINDSIGHT_API_KEY, BENCH_MEMORY_READY_TIMEOUT_MS);
      health/version readiness and seeded retrieval are polled before any measured task.
    --single-tag-guard opts into the dedicated guarded lab only: it sets
    memory.options.singleTagGuard=true for the real arm and is never assumed
    for arbitrary banks. Omit it for an unguarded bank; no guard is claimed.
    Each measured case x arm is one independent dsh task (scripted seed/probe/readback
    sessions are excluded). --task-limit=N is a per-invocation hard guard on planned measured
    dsh tasks (default 10 for live). The shared real acceptance ledger is external to
    the benchmark and counts ten dsh tasks across E2E and Benchmark, not API requests.
    Select fewer --cases/--arms to fit your reserved budget.
    Example (budgeted live model, 4 dsh tasks):
      pnpm benchmark:live memory --cases=explore,conflict --arms=off,text --task-limit=4
pnpm benchmark:live [code|cli|computer|repair|drift|impact|memory] [options]
  Opt-in paired model runs; one persistent dsh SDK agent per task including feedback.
  Requires LITELLM_BASE_URL and LITELLM_API_KEY.
  Per-response output tokens: computer 1536; code/cli 2048; repair/drift/impact 4096.
  Override a task with BENCH_MAX_TOKENS_<TASK> (1-8192), e.g. BENCH_MAX_TOKENS_IMPACT=6144.
  Solve requests: code/cli/repair 9; computer/drift/impact 12; memory 24. Starting a subagent
  raises the shared total to 16, including earlier requests. Review is separate (8); memory
  samples do not run a review phase.
Requires x86_64 Linux, Nix devshell, user namespaces, dsh, and a built working tree:
  pnpm --filter 'dsh-grimoire...' run build && cargo build --locked -p weaved
BENCH_REV (default 59f42cb; drift/impact default d7f410cf728a2a89a3262b3b188342b408ee859f) or BENCH_BEFORE may select the baseline, not both.
Results: e2e/.artifacts/benchmark/<run>/report.txt, summary.json and paired evidence.
Private memory evidence stays under e2e/.artifacts/benchmark/<run>/ (mode 0700);
transcripts are private and never committed or used as grading inputs.
Private local transcripts (offline and live, default; transcripts dir 0700, file 0600):
  e2e/.artifacts/benchmark/<run>/transcripts/<task>-<variant>.jsonl
  One ordered file per attempt; streams parent and subagent visible events and
  tool inputs/returned text, including Code Mode and shell arguments, even on
  partial failure. Solve and review phases are separate; correlate by sessionId
  and callId. Omits thinking, provider headers and internal streams.
  May contain sensitive material even when regular evidence is projected: do not
  share or include in reports or published evidence; never use for grading or rescore.
EOF
}
usage() {
  echo 'usage: pnpm benchmark [code|cli|computer|repair|drift|impact|memory] [--entry=baseline|paired|memory] [--calls=serial|multi|both] [--seed=N] ...' >&2
  echo '       memory: [--cases=a,b] [--arms=off,text,...] [--task-limit=N] [--hindsight=URL --bank=NAME] [--single-tag-guard]' >&2
  echo '       pnpm benchmark:live [code|cli|computer|repair|drift|impact|memory] ...' >&2
}
live=0
entry=baseline
entry_set=0
calls_arg=
seed_arg=
cases_arg=
arms_arg=
task_limit_arg=
hindsight_arg=
bank_arg=
single_tag_guard=0
tasks_selected=()
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg=${args[$i]}
  case "$arg" in
    --live) live=1 ;;
    --help|-h) help; exit 0 ;;
    --entry=*) entry=${arg#--entry=}; entry_set=1 ;;
    --entry)
      (( i + 1 < ${#args[@]} )) || { echo '--entry requires a value' >&2; exit 2; }
      i=$((i + 1)); entry=${args[$i]}; entry_set=1 ;;
    --calls=*) calls_arg=${arg#--calls=} ;;
    --calls)
      (( i + 1 < ${#args[@]} )) || { echo '--calls requires a value' >&2; exit 2; }
      i=$((i + 1)); calls_arg=${args[$i]} ;;
    --seed=*) seed_arg=${arg#--seed=} ;;
    --seed)
      (( i + 1 < ${#args[@]} )) || { echo '--seed requires a value' >&2; exit 2; }
      i=$((i + 1)); seed_arg=${args[$i]} ;;
    --cases=*) cases_arg=${arg#--cases=} ;;
    --cases)
      (( i + 1 < ${#args[@]} )) || { echo '--cases requires a value' >&2; exit 2; }
      i=$((i + 1)); cases_arg=${args[$i]} ;;
    --arms=*) arms_arg=${arg#--arms=} ;;
    --arms)
      (( i + 1 < ${#args[@]} )) || { echo '--arms requires a value' >&2; exit 2; }
      i=$((i + 1)); arms_arg=${args[$i]} ;;
    --task-limit=*) task_limit_arg=${arg#--task-limit=} ;;
    --task-limit)
      (( i + 1 < ${#args[@]} )) || { echo '--task-limit requires a value' >&2; exit 2; }
      i=$((i + 1)); task_limit_arg=${args[$i]} ;;
    --hindsight=*) hindsight_arg=${arg#--hindsight=} ;;
    --hindsight)
      (( i + 1 < ${#args[@]} )) || { echo '--hindsight requires a value' >&2; exit 2; }
      i=$((i + 1)); hindsight_arg=${args[$i]} ;;
    --bank=*) bank_arg=${arg#--bank=} ;;
    --bank)
      (( i + 1 < ${#args[@]} )) || { echo '--bank requires a value' >&2; exit 2; }
      i=$((i + 1)); bank_arg=${args[$i]} ;;
    --single-tag-guard) single_tag_guard=1 ;;
    code|cli|computer|repair|drift|impact|memory) tasks_selected+=("$arg") ;;
    *) echo "invalid argument: $arg" >&2; usage; exit 2 ;;
  esac
done
if (( entry_set == 0 )) && [[ " ${tasks_selected[*]:-} " == *" memory "* ]]; then
  entry=memory
fi
if [[ $entry != baseline && $entry != paired && $entry != memory ]]; then
  echo '--entry must be baseline, paired or memory' >&2
  exit 2
fi
if [[ -n $cases_arg || -n $arms_arg || -n $task_limit_arg || -n $hindsight_arg || -n $bank_arg || $single_tag_guard -eq 1 ]]; then
  [[ $entry == memory ]] || { echo '--cases/--arms/--task-limit/--hindsight/--bank/--single-tag-guard require the memory entry' >&2; exit 2; }
fi
if [[ $entry == memory ]]; then
  if (( ${#tasks_selected[@]} > 0 )); then
    for selected_task in "${tasks_selected[@]}"; do
      [[ $selected_task == memory ]] || { echo 'the memory entry supports only the memory task' >&2; exit 2; }
    done
  fi
  if [[ -n $calls_arg || -n $seed_arg ]]; then
    echo '--calls and --seed are not supported with the memory entry' >&2
    exit 2
  fi
  if [[ -n ${BENCH_REV:-} || -n ${BENCH_BEFORE:-} ]]; then
    echo 'the memory entry uses the working tree only; unset BENCH_REV and BENCH_BEFORE' >&2
    exit 2
  fi
fi
if (( live )) && [[ $entry == paired ]]; then
  echo '--entry=paired is for offline calibration only' >&2
  exit 2
fi
if [[ $entry == paired && -n $calls_arg ]]; then
  echo '--calls is not supported with --entry=paired' >&2
  exit 2
fi
if [[ $entry == paired ]]; then
  if (( ${#tasks_selected[@]} > 0 )); then
    for selected_task in "${tasks_selected[@]}"; do
      case "$selected_task" in
        drift|impact|cli) ;;
        *) echo '--entry=paired supports drift, impact and cli' >&2; exit 2 ;;
      esac
    done
  fi
  if [[ -n ${BENCH_REV:-} || -n ${BENCH_BEFORE:-} ]]; then
    echo '--entry=paired uses the working tree only; unset BENCH_REV and BENCH_BEFORE' >&2
    exit 2
  fi
fi
if (( live )) && [[ -n $calls_arg ]]; then
  echo '--calls is for scripted calibration only' >&2
  exit 2
fi
if [[ -n $calls_arg && $calls_arg != serial && $calls_arg != multi && $calls_arg != both ]]; then
  echo '--calls must be serial, multi or both' >&2
  exit 2
fi
if [[ -n $seed_arg && ! $seed_arg =~ ^[0-9]+$ ]]; then
  echo '--seed must be a non-negative integer' >&2
  exit 2
fi
if [[ -n $seed_arg && ( ${#tasks_selected[@]} -ne 1 || ${tasks_selected[0]} != drift ) ]]; then
  echo '--seed is supported only when selecting drift' >&2
  exit 2
fi
if [[ -n $calls_arg && ( ${#tasks_selected[@]} -ne 1 || ( ${tasks_selected[0]} != drift && ${tasks_selected[0]} != impact ) ) ]]; then
  echo '--calls is supported only when selecting drift or impact' >&2
  exit 2
fi
if [[ -n ${BENCH_REV:-} && -n ${BENCH_BEFORE:-} ]]; then
  echo 'Set either BENCH_REV or BENCH_BEFORE, not both' >&2
  exit 2
fi
if (( live )); then
  missing=()
  [[ -n ${LITELLM_BASE_URL:-} ]] || missing+=(LITELLM_BASE_URL)
  [[ -n ${LITELLM_API_KEY:-} ]] || missing+=(LITELLM_API_KEY)
  if (( ${#missing[@]} )); then
    echo "pnpm benchmark:live requires: ${missing[*]}" >&2
    exit 2
  fi
fi
export E2E_BASH=/bin/bash E2E_SH=/bin/sh
if [[ $entry == memory ]]; then
  [[ -x target/debug/weaved && -f packages/dsh-grimoire/lib/index.js ]] || { echo 'Build plugin and weaved first' >&2; exit 2; }
  export BENCH_RUNTIME=${BENCH_RUNTIME:-$(env -u LITELLM_BASE_URL -u LITELLM_API_KEY nix build --no-link --impure --print-out-paths --file benchmark/runtime.nix)}
  node benchmark/src/run.ts "$@"
  exit 0
fi
export BENCH_RUNTIME
BENCH_RUNTIME=$(env -u LITELLM_BASE_URL -u LITELLM_API_KEY nix build --no-link --impure --print-out-paths --file benchmark/runtime.nix)
if [[ $entry == paired ]]; then
  [[ -x target/debug/weaved && -f packages/dsh-grimoire/lib/index.js ]] || { echo 'Build plugin and weaved first' >&2; exit 2; }
  node benchmark/src/run.ts "$@"
  exit 0
fi
default_rev=59f42cb
for selected_task in "${tasks_selected[@]:-}"; do
  case "$selected_task" in
    drift|impact) default_rev=d7f410cf728a2a89a3262b3b188342b408ee859f ;;
  esac
done
export BENCH_REV=${BENCH_REV:-$default_rev}
if [[ -z ${BENCH_BEFORE:-} ]]; then
  BENCH_BEFORE=$(mktemp -d)
  trap 'rm -rf -- "$BENCH_BEFORE"' EXIT
  git archive "$BENCH_REV" | tar -xf - -C "$BENCH_BEFORE"
  printf '%s\n' "$BENCH_REV" > "$BENCH_BEFORE/.benchmark-revision"
  (
    cd "$BENCH_BEFORE"
    unset LITELLM_BASE_URL LITELLM_API_KEY CARGO_TARGET_DIR
    export CARGO_NET_OFFLINE=true CI=1
    pnpm install --offline --frozen-lockfile --ignore-scripts
    pnpm --filter 'dsh-grimoire...' run build
    cargo build --locked --offline -p weaved
  )
fi
BENCH_BEFORE=$(realpath "$BENCH_BEFORE")
if [[ $BENCH_BEFORE == "$(realpath .)" ]]; then
  echo 'BENCH_BEFORE must be the frozen baseline build, not the working tree' >&2
  exit 2
fi
export BENCH_BEFORE
for entry in "$BENCH_BEFORE" .; do
  [[ -x $entry/target/debug/weaved && -f $entry/packages/dsh-grimoire/lib/index.js ]] || { echo "Build plugin and weaved in $entry first" >&2; exit 2; }
done
node benchmark/src/run.ts "$@"
