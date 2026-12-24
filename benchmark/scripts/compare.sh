#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
help() {
  cat <<'EOF'
pnpm benchmark [code|cli|computer|repair|drift|impact] [options]
  Default entry=baseline: offline calibration with an in-process MCP reload probe (code cli computer; repair/drift/impact opt-in).
  drift options: --seed=<non-negative integer> (default 1), --calls=serial|multi|both (default serial).
  impact option: --calls=serial|multi|both.
  --entry=paired: same-build offline paired calibration. drift and impact compare
    direct vs code_mode; cli compares direct tools vs the LSP/MCP shell command bridge.
    Select drift, impact and/or cli (default all three); --seed applies to drift.
    Uses the working tree only; no baseline build and no --calls/--live.
pnpm benchmark:live [code|cli|computer|repair|drift|impact] [options]
  Opt-in paired model runs; one persistent dsh SDK agent per task including feedback.
  Requires LITELLM_BASE_URL and LITELLM_API_KEY.
  Per-response output tokens: computer 1536; code/cli 2048; repair/drift/impact 4096.
  Override a task with BENCH_MAX_TOKENS_<TASK> (1-8192), e.g. BENCH_MAX_TOKENS_IMPACT=6144.
  Solve requests: code/cli/repair 9; computer/drift/impact 12. Starting a subagent
  raises the shared total to 16, including earlier requests. Review is separate (8).
Requires x86_64 Linux, Nix devshell, user namespaces, dsh, and a built working tree:
  pnpm --filter 'dsh-grimoire...' run build && cargo build --locked -p weaved
BENCH_REV (default 59f42cb; drift/impact default d7f410cf728a2a89a3262b3b188342b408ee859f) or BENCH_BEFORE may select the baseline, not both.
Results: e2e/.artifacts/benchmark/<run>/report.txt, summary.json and paired evidence.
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
  echo 'usage: pnpm benchmark [code|cli|computer|repair|drift|impact] [--entry=baseline|paired] [--calls=serial|multi|both] [--seed=N] ...' >&2
  echo '       pnpm benchmark:live [code|cli|computer|repair|drift|impact] ...' >&2
}
live=0
entry=baseline
calls_arg=
seed_arg=
tasks_selected=()
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg=${args[$i]}
  case "$arg" in
    --live) live=1 ;;
    --help|-h) help; exit 0 ;;
    --entry=*) entry=${arg#--entry=} ;;
    --entry)
      (( i + 1 < ${#args[@]} )) || { echo '--entry requires a value' >&2; exit 2; }
      i=$((i + 1)); entry=${args[$i]} ;;
    --calls=*) calls_arg=${arg#--calls=} ;;
    --calls)
      (( i + 1 < ${#args[@]} )) || { echo '--calls requires a value' >&2; exit 2; }
      i=$((i + 1)); calls_arg=${args[$i]} ;;
    --seed=*) seed_arg=${arg#--seed=} ;;
    --seed)
      (( i + 1 < ${#args[@]} )) || { echo '--seed requires a value' >&2; exit 2; }
      i=$((i + 1)); seed_arg=${args[$i]} ;;
    code|cli|computer|repair|drift|impact) tasks_selected+=("$arg") ;;
    *) echo "invalid argument: $arg" >&2; usage; exit 2 ;;
  esac
done
if [[ $entry != baseline && $entry != paired ]]; then
  echo '--entry must be baseline or paired' >&2
  exit 2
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
