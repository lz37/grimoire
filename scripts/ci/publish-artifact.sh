#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: $0 <artifact-directory>" >&2
}

fail() {
  echo "publish: $*" >&2
  exit 1
}

if [[ $# -ne 1 ]]; then
  usage
  exit 2
fi

artifact_dir=$1
: "${COMMIT:?COMMIT must be the 40-character commit SHA}"
: "${GITHUB_REPOSITORY_OWNER:?GITHUB_REPOSITORY_OWNER is required}"
: "${GITHUB_ACTOR:?GITHUB_ACTOR is required}"
: "${GH_TOKEN:?GH_TOKEN is required}"

[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "COMMIT must be a 40-character lowercase hexadecimal SHA"
[[ "$GITHUB_REPOSITORY_OWNER" =~ ^[A-Za-z0-9-]+$ ]] || fail "unexpected repository owner"

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

# The write-token publish path never receives live model or package-manager credentials.
unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN CACHIX_SIGNING_KEY NPM_TOKEN

command -v nix >/dev/null 2>&1 || fail "nix is required"
command -v jq >/dev/null 2>&1 || fail "jq is required"
command -v base64 >/dev/null 2>&1 || fail "base64 is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

[[ -d "$artifact_dir" ]] || fail "artifact directory does not exist: $artifact_dir"
image_tar="$artifact_dir/image.tar"
[[ -f "$image_tar" ]] || fail "missing image archive: $image_tar"
[[ -f "$artifact_dir/image.tar.sha256" ]] || fail "missing image archive checksum"
[[ -f "$artifact_dir/image-name.txt" ]] || fail "missing image name metadata"
[[ -f "$artifact_dir/image-ref.txt" ]] || fail "missing image reference metadata"
[[ -f "$artifact_dir/commit.txt" ]] || fail "missing commit metadata"

image_name=$(<"$artifact_dir/image-name.txt")
image_ref=$(<"$artifact_dir/image-ref.txt")
artifact_commit=$(<"$artifact_dir/commit.txt")
[[ "$artifact_commit" == "$COMMIT" ]] || fail "artifact commit does not match COMMIT"
[[ "$image_name" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || fail "unexpected image name: $image_name"
[[ "$image_ref" =~ ^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
  fail "unexpected image reference: $image_ref"
[[ "${image_ref%%:*}" == "$image_name" ]] || fail "image name and reference disagree"

(
  cd "$artifact_dir"
  sha256sum --check --strict image.tar.sha256 >/dev/null
) || fail "image archive checksum failed"

nixpkgs_rev=$(
  jq -er '. as $lock | $lock.nodes[$lock.nodes.root.inputs.nixpkgs].locked.rev' flake.lock
) || fail "cannot resolve the root nixpkgs input from flake.lock"
[[ "$nixpkgs_rev" =~ ^[0-9a-f]{40}$ ]] || fail "cannot read locked root nixpkgs revision from flake.lock"

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-publish.XXXXXX")
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

umask 077
auth_file="$tmp/auth.json"
auth_b64=$(
  printf '%s:%s' "$GITHUB_ACTOR" "$GH_TOKEN" | base64 --wrap=0
)
printf '{"auths":{"ghcr.io":{"auth":"%s"}}}\n' "$auth_b64" >"$auth_file"
chmod 600 "$auth_file"
unset auth_b64 GH_TOKEN

registry_owner=${GITHUB_REPOSITORY_OWNER,,}
destination="docker://ghcr.io/${registry_owner}/${image_name}:${COMMIT}"
echo "[ci] publishing ${image_ref} to ${destination}"

REGISTRY_AUTH_FILE="$auth_file" nix run --option accept-flake-config true \
  "github:NixOS/nixpkgs/${nixpkgs_rev}#skopeo" -- \
  --insecure-policy copy "docker-archive:${image_tar}:${image_ref}" "$destination"
