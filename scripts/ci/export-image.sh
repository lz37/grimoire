#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: $0 <output-directory> [--all | image-name]" >&2
}

fail() {
  echo "export: $*" >&2
  exit 1
}

if [[ $# -ne 1 && $# -ne 2 ]]; then
  usage
  exit 2
fi

output_dir=$1
selected_name=${2:-}
bulk=
if [[ "$selected_name" == "--all" ]]; then
  bulk=1
  selected_name=
fi
repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

# Offline build and export must never consume credentials from the invoking shell.
unset LITELLM_BASE_URL LITELLM_API_KEY DEEPSEEK_API_KEY OPENAI_API_KEY OPENAI_BASE_URL \
  ANTHROPIC_API_KEY ANTHROPIC_BASE_URL E2E_MEMORY_LIVE_URL E2E_MEMORY_LIVE_MODEL \
  BENCH_MEMORY_HINDSIGHT_API_KEY HINDSIGHT_API_KEY CACHIX_AUTH_TOKEN CACHIX_SIGNING_KEY \
  NPM_TOKEN GITHUB_TOKEN GH_TOKEN

command -v jq >/dev/null 2>&1 || fail "jq is required"

products_file="$repo_root/scripts/ci/products.json"
[[ -f "$products_file" ]] || fail "missing product catalog: $products_file"

if [[ -e "$output_dir" ]]; then
  if [[ ! -d "$output_dir" || -L "$output_dir" ]]; then
    fail "output path is not a real directory: $output_dir"
  fi
fi

if [[ -z "$bulk" && -z "$selected_name" ]]; then
  # Formal delivery keeps its single-archive layout and metadata files.
  if [[ -e "$output_dir" && -n "$(find "$output_dir" -mindepth 1 -print -quit)" ]]; then
    fail "output directory must be empty: $output_dir"
  fi
elif [[ -n "$selected_name" ]]; then
  [[ "$selected_name" =~ ^[a-z0-9][a-z0-9._-]*$ ]] ||
    fail "unexpected image product name: $selected_name"
  selected_attr=$(
    jq -er --arg name "$selected_name" '.images[$name] // empty' "$products_file"
  ) || fail "unknown image product: $selected_name"
  [[ "$selected_attr" =~ ^[a-z0-9][a-z0-9._-]*$ ]] ||
    fail "unexpected image attribute in catalog: $selected_attr"
fi

if [[ -n "$bulk" ]]; then
  if [[ -n "${GRIMOIRE_SELECTION:-}" ]]; then
    bulk_plan=$(jq -r --arg commit "${GITHUB_SHA:-}" --slurpfile selection "$GRIMOIRE_SELECTION" '
      $selection[0] as $plan |
      if $commit != "" and $commit != $plan.commit then error("Nightly selection belongs to another commit")
      else
        ($plan.cache[] | ["cache", .] | @tsv),
        ($plan.images[] as $name |
          ["image", $name, (.images[$name] // error("unknown image product: \($name)"))] | @tsv)
      end
    ' "$products_file")
  else
    bulk_plan=$'cache\tweaved\ncache\tgrimoire-controller\n'
    bulk_plan+=$(jq -er '.images | to_entries[] | ["image", .key, .value] | @tsv' "$products_file")
  fi
  image_names=()
  image_attrs=()
  cache_attrs=()
  if [[ -n "$bulk_plan" ]]; then
    while IFS=$'\t' read -r kind name attr; do
      if [[ "$kind" == cache ]]; then
        cache_attrs+=("$name")
      else
        image_names+=("$name")
        image_attrs+=("$attr")
      fi
    done <<<"$bulk_plan"
  fi
  if ((${#cache_attrs[@]})) || [[ -n "${GRIMOIRE_CACHE_ROOTS:-}" ]]; then
    [[ ${GRIMOIRE_CACHE_ROOTS:-} == /* ]] || fail "GRIMOIRE_CACHE_ROOTS must be an absolute path"
  fi
  if ((${#cache_attrs[@]} == 0 && ${#image_attrs[@]} == 0)); then
    if [[ -n "${GRIMOIRE_CACHE_ROOTS:-}" ]]; then : >"$GRIMOIRE_CACHE_ROOTS"; fi
    exit 0
  fi
fi
command -v nix >/dev/null 2>&1 || fail "nix is required"
if [[ -z "$bulk" ]] || ((${#image_attrs[@]})); then mkdir -p -- "$output_dir"; fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-export.XXXXXX")
export_tmp=
cleanup() {
  if [[ -n "$export_tmp" ]]; then
    rm -f -- "$export_tmp"
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

candidate="$tmp/candidate"
bash "$repo_root/scripts/ci/prepare-candidate.sh" "$candidate" >/dev/null

if [[ -n "$bulk" ]]; then
  if ((${#cache_attrs[@]})); then
    build_args=()
    for attr in "${cache_attrs[@]}"; do
      build_args+=("path:$candidate#packages.x86_64-linux.$attr")
    done
    cache_paths=$(nix build --no-link --print-out-paths --no-update-lock-file \
      --option accept-flake-config true "${build_args[@]}")
    printf '%s\n' "$cache_paths" >"$GRIMOIRE_CACHE_ROOTS"
  elif [[ -n "${GRIMOIRE_CACHE_ROOTS:-}" ]]; then
    : >"$GRIMOIRE_CACHE_ROOTS"
  fi

  for i in "${!image_attrs[@]}"; do
    name=${image_names[$i]}
    archive="$output_dir/$name.oci.tar"
    export_tmp="$output_dir/.${name}.oci.tar.tmp.$$"
    rm -f -- "$export_tmp"
    echo "[ci] exporting ${name} to ${archive}"
    nix run --no-update-lock-file --option accept-flake-config true \
      "path:$candidate#packages.x86_64-linux.${image_attrs[$i]}.copyTo" \
      -- "oci-archive:${export_tmp}:${name}"
    mv -- "$export_tmp" "$archive"
    export_tmp=
  done
  exit 0
fi

if [[ -n "$selected_name" ]]; then
  image=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
    "path:$candidate#packages.x86_64-linux.${selected_attr}")

  bash "$repo_root/scripts/ci/check-artifacts.sh" \
    --product "${selected_name}=${image}" >/dev/null

  image_name=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
    "path:$candidate#packages.x86_64-linux.${selected_attr}.imageName")
  image_ref=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
    "path:$candidate#packages.x86_64-linux.${selected_attr}.imageRefUnsafe")
  [[ "$image_name" == "$selected_name" ]] ||
    fail "catalog name ${selected_name} disagrees with image name ${image_name}"
  [[ "${image_ref%%:*}" == "$selected_name" ]] ||
    fail "unexpected image reference: $image_ref"

  export_tmp="$output_dir/.${selected_name}.oci.tar.tmp.$$"
  rm -f -- "$export_tmp"
  echo "[ci] exporting ${image_ref} to ${output_dir}/${selected_name}.oci.tar"
  nix run --no-update-lock-file --option accept-flake-config true \
    "path:$candidate#packages.x86_64-linux.${selected_attr}.copyTo" \
    -- "oci-archive:${export_tmp}:${selected_name}"
  bash "$repo_root/scripts/ci/check-artifacts.sh" \
    --oci "${selected_name}=${export_tmp}" >/dev/null
  mv -- "$export_tmp" "$output_dir/${selected_name}.oci.tar"
  export_tmp=
  echo "[ci] exported single-manifest OCI archive at ${output_dir}/${selected_name}.oci.tar"
  exit 0
fi

base_attr=$(jq -er '.images["grimoire"] // empty' "$products_file") ||
  fail "catalog is missing the grimoire image"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

weaved=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.weaved")
controller=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.grimoire-controller")
image=$(nix build --no-link --print-out-paths --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.${base_attr}")

bash "$repo_root/scripts/ci/check-artifacts.sh" \
  --weaved "$weaved" \
  --controller "$controller" \
  --image "$image" >/dev/null

image_name=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.${base_attr}.imageName")
image_ref=$(nix eval --raw --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.${base_attr}.imageRefUnsafe")
[[ "$image_name" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || fail "unexpected image name: $image_name"
[[ "$image_ref" =~ ^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
  fail "unexpected image reference: $image_ref"

image_tar="$output_dir/image.tar"
echo "[ci] exporting ${image_ref} to ${image_tar}"
nix run --no-update-lock-file --option accept-flake-config true \
  "path:$candidate#packages.x86_64-linux.${base_attr}.copyTo" \
  -- "docker-archive:${image_tar}:${image_ref}"

printf '%s\n' "$image_name" >"$output_dir/image-name.txt"
printf '%s\n' "$image_ref" >"$output_dir/image-ref.txt"
(
  cd "$output_dir"
  sha256sum image.tar >image.tar.sha256
)
echo "[ci] exported image archive at ${image_tar}"
