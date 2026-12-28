#!/usr/bin/env bash
set -euo pipefail

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

# Offline verification must never consume credentials from the invoking shell.
unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN NPM_TOKEN GITHUB_TOKEN GH_TOKEN

for tool in pnpm cargo node wasm-bindgen pkl bwrap; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "missing $tool; run through 'bash scripts/ci/with-devshell.sh bash scripts/ci/verify-workspace.sh' or inside the Nix devshell" >&2
    exit 1
  fi
done

# Ubuntu's path-based user namespace policy does not cover the Nix store.
# Load a job-local profile for the devshell's bwrap, not a system-wide sysctl.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  bwrap=$(realpath -e -- "$(command -v bwrap)")
  if [[ ! $bwrap =~ ^/nix/store/[a-z0-9]{32}-bubblewrap-[0-9a-zA-Z.+_-]+/bin/bwrap$ ]]; then
    echo "expected the Nix bubblewrap binary, got $bwrap" >&2
    exit 1
  fi
  echo "[ci] allow isolated user namespaces for $bwrap"
  sudo -n /usr/sbin/apparmor_parser -a <<EOF
abi <abi/4.0>,
profile grimoire-ci-bwrap $bwrap flags=(unconfined) {
  userns,
}
EOF
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-workspace.XXXXXX")
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

export DSH_HOME="$tmp/dsh-home"
mkdir -p -- "$DSH_HOME"

pkl_lock_before=$(sha256sum PklProject.deps.json)

echo "[ci] lockfiles and toolchain pins"
pnpm install --frozen-lockfile
pnpm check:wasm-toolchain
cargo metadata --locked --format-version 1 >/dev/null

echo "[ci] rebuild generated boundaries from clean outputs"
rm -rf -- \
  packages/sigil/src/protocol.gen.ts \
  packages/arcanist/src/contracts/generated \
  packages/schema-ts/dist \
  packages/*/lib

echo "[ci] build plugin, node and generated interfaces"
pnpm --filter 'dsh-grimoire...' run build
cargo build --locked -p weaved

echo "[ci] workspace typecheck, lint and formatting"
pnpm check

echo "[ci] offline tests"
pnpm test

echo "[ci] Rust format, clippy and tests"
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace

pkl_lock_after=$(sha256sum PklProject.deps.json)
if [[ "$pkl_lock_before" != "$pkl_lock_after" ]]; then
  echo "PklProject.deps.json changed during verification; resolve the Pkl lock intentionally" >&2
  exit 1
fi
