#!/usr/bin/env bash
set -euo pipefail

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN CACHIX_SIGNING_KEY \
  NPM_TOKEN GITHUB_TOKEN GH_TOKEN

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

products_file="$repo_root/scripts/ci/products.json"
[[ -f "$products_file" ]] || {
  echo "missing product catalog: $products_file" >&2
  exit 1
}
command -v jq >/dev/null 2>&1 || {
  echo "jq is required to read $products_file" >&2
  exit 1
}
image_checks=()
while IFS=$'\t' read -r image_name image_attr; do
  image_output=$(nix build --no-link --print-out-paths --no-update-lock-file \
    --option accept-flake-config true "path:$candidate#packages.x86_64-linux.${image_attr}")
  image_checks+=(--product "${image_name}=${image_output}")
done < <(jq -er '.images | to_entries[] | [.key, .value] | @tsv' "$products_file")
[[ ${#image_checks[@]} -gt 0 ]] || {
  echo "no image products in $products_file" >&2
  exit 1
}

echo "[ci] artifact assertions"
bash "$repo_root/scripts/ci/check-artifacts.sh" \
  --weaved "$weaved" \
  --controller "$controller" \
  "${image_checks[@]}"

echo "[ci] Nix CI checks (includes nixosModules.weaved and image exporter checks)"
nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#checks.x86_64-linux.ci-artifacts" \
  "path:$candidate#checks.x86_64-linux.ci-workflows" \
  "path:$candidate#checks.x86_64-linux.ci-scripts"

if [[ -n "${GRIMOIRE_CACHE_ROOTS:-}" ]]; then
  cache_roots=("$weaved" "$controller")
  for entry in "${image_checks[@]}"; do
    [[ "$entry" == --product ]] && continue
    cache_roots+=("${entry#*=}")
  done
  printf '%s\n' "${cache_roots[@]}" >"$GRIMOIRE_CACHE_ROOTS"
fi
