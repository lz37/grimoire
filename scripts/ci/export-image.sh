#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: $0 <output-directory>" >&2
}

fail() {
  echo "export: $*" >&2
  exit 1
}

if [[ $# -ne 1 ]]; then
  usage
  exit 2
fi

output_dir=$1
repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

# Offline build and export must never consume credentials from the invoking shell.
unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN NPM_TOKEN GITHUB_TOKEN GH_TOKEN

command -v nix >/dev/null 2>&1 || fail "nix is required"
command -v jq >/dev/null 2>&1 || fail "jq is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

if [[ -e "$output_dir" ]]; then
  if [[ ! -d "$output_dir" || -L "$output_dir" ]]; then
    fail "output path is not a real directory: $output_dir"
  fi
  if [[ -n "$(find "$output_dir" -mindepth 1 -print -quit)" ]]; then
    fail "output directory must be empty: $output_dir"
  fi
fi
mkdir -p -- "$output_dir"

if [[ -n "${COMMIT:-}" ]]; then
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "COMMIT must be a 40-character lowercase hexadecimal SHA"
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-export.XXXXXX")
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

candidate="$tmp/candidate"
bash "$repo_root/scripts/ci/prepare-candidate.sh" "$candidate" >/dev/null

weaved=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.weaved")
controller=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-controller")
image=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-image")

bash "$repo_root/scripts/ci/check-artifacts.sh" \
  --weaved "$weaved" \
  --controller "$controller" \
  --image "$image" >/dev/null

image_name=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-image.imageName")
image_ref=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-image.imageRefUnsafe")
[[ "$image_name" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || fail "unexpected image name: $image_name"
[[ "$image_ref" =~ ^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
  fail "unexpected image reference: $image_ref"

image_tar="$output_dir/image.tar"
echo "[ci] exporting ${image_ref} to ${image_tar}"
nix run --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-image.copyTo" \
  -- "docker-archive:${image_tar}:${image_ref}"

printf '%s\n' "$image_name" >"$output_dir/image-name.txt"
printf '%s\n' "$image_ref" >"$output_dir/image-ref.txt"
if [[ -n "${COMMIT:-}" ]]; then
  printf '%s\n' "$COMMIT" >"$output_dir/commit.txt"
fi
(
  cd "$output_dir"
  sha256sum image.tar >image.tar.sha256
)
echo "[ci] exported image archive at ${image_tar}"
