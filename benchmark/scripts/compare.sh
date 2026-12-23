#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
help() {
  cat <<'EOF'
pnpm benchmark [code|cli|computer|repair|drift|impact] [options]
  Default: offline calibration with an in-process MCP reload probe (code cli computer; repair/drift/impact opt-in).
  drift options: --seed=<non-negative integer> (default 1), --calls=serial|multi|both (default serial).
  impact option: --calls=serial|multi|both.
pnpm benchmark:live [code|cli|computer|repair|drift|impact] [options]
  Opt-in paired model runs; one persistent dsh SDK agent per task including feedback.
  Requires LITELLM_BASE_URL and LITELLM_API_KEY.
Requires x86_64 Linux, Nix devshell, user namespaces, dsh, and a built working tree:
  pnpm --filter 'dsh-grimoire...' run build && cargo build --locked -p weaved
BENCH_REV (default 59f42cb; drift/impact default d7f410cf728a2a89a3262b3b188342b408ee859f) or BENCH_BEFORE may select the baseline, not both.
Results: e2e/.artifacts/benchmark/<run>/report.txt, summary.json and paired evidence.
EOF
}
usage() {
  echo 'usage: pnpm benchmark [code|cli|computer|repair|drift|impact] [--calls=serial|multi|both] [--seed=N] ...' >&2
  echo '       pnpm benchmark:live [code|cli|computer|repair|drift|impact] ...' >&2
}
live=0
calls_arg=
seed_arg=
tasks_selected=()
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg=${args[$i]}
  case "$arg" in
    --live) live=1 ;;
    --help|-h) help; exit 0 ;;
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
default_rev=59f42cb
for selected_task in "${tasks_selected[@]:-}"; do
  case "$selected_task" in
    drift|impact) default_rev=d7f410cf728a2a89a3262b3b188342b408ee859f ;;
  esac
done
export BENCH_REV=${BENCH_REV:-$default_rev}
export BENCH_RUNTIME
BENCH_RUNTIME=$(env -u LITELLM_BASE_URL -u LITELLM_API_KEY nix build --no-link --impure --print-out-paths --file benchmark/runtime.nix)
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
