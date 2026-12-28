#!/usr/bin/env bash
set -euo pipefail

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN NPM_TOKEN GITHUB_TOKEN GH_TOKEN

if ! command -v nix >/dev/null 2>&1; then
  echo "missing nix; install Nix or run inside the flake environment" >&2
  exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-nix.XXXXXX")
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

candidate="$tmp/candidate"
bash "$repo_root/scripts/ci/prepare-candidate.sh" "$candidate" >/dev/null

echo "[ci] flake lock resolution"
nix flake metadata --json --no-update-lock-file --option accept-flake-config true "path:$candidate" >/dev/null

echo "[ci] Nix package outputs"
weaved=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.weaved")
controller=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-controller")
image=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-image")

echo "[ci] artifact assertions"
bash "$repo_root/scripts/ci/check-artifacts.sh" \
  --weaved "$weaved" \
  --controller "$controller" \
  --image "$image"

echo "[ci] Nix CI checks (includes nixosModules.weaved and image exporter checks)"
nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#checks.x86_64-linux.ci-artifacts" \
  "path:$candidate#checks.x86_64-linux.ci-workflows" \
  "path:$candidate#checks.x86_64-linux.ci-scripts"
