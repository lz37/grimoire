#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
help() {
  cat <<'EOF'
pnpm benchmark [code|cli|computer|repair] ...
  Default: offline calibration with an in-process MCP reload probe (code cli computer; repair opt-in).
pnpm benchmark:live [code|cli|computer|repair] ...
  Opt-in paired model runs; one persistent dsh SDK agent per task including feedback.
  Requires LITELLM_BASE_URL and LITELLM_API_KEY.
Requires x86_64 Linux, Nix devshell, user namespaces, dsh, and a built working tree:
  pnpm --filter 'dsh-grimoire...' run build && cargo build --locked -p weaved
BENCH_REV (default 59f42cb) or BENCH_BEFORE may select the baseline, not both.
Results: e2e/.artifacts/benchmark/<run>/report.txt, summary.json and paired evidence.
EOF
}
usage() {
  echo 'usage: pnpm benchmark [code|cli|computer|repair] ...' >&2
  echo '       pnpm benchmark:live [code|cli|computer|repair] ...' >&2
}
live=0
for arg in "$@"; do
  case "$arg" in
    --live) live=1 ;;
    --help|-h) help; exit 0 ;;
    code|cli|computer|repair) ;;
    *) echo "invalid argument: $arg" >&2; usage; exit 2 ;;
  esac
done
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
export BENCH_REV=${BENCH_REV:-59f42cb}
export BENCH_RUNTIME
BENCH_RUNTIME=$(env -u LITELLM_BASE_URL -u LITELLM_API_KEY nix build --no-link --impure --print-out-paths --file benchmark/runtime.nix)
if [[ -z ${BENCH_BEFORE:-} ]]; then
  BENCH_BEFORE=$(mktemp -d)
  trap 'rm -rf -- "$BENCH_BEFORE"' EXIT
  git archive "$BENCH_REV" | tar -xf - -C "$BENCH_BEFORE"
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
export BENCH_BEFORE
for entry in "$BENCH_BEFORE" .; do
  [[ -x $entry/target/debug/weaved && -f $entry/packages/dsh-grimoire/lib/index.js ]] || { echo "Build plugin and weaved in $entry first" >&2; exit 2; }
done
node benchmark/src/run.ts "$@"
