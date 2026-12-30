#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: check-artifacts.sh [--weaved PATH] [--controller PATH] [--image PATH]
                          [--product NAME=PATH]... [--oci NAME=PATH]...
EOF
}

fail() {
  echo "artifact check failed: $*" >&2
  exit 1
}

weaved=
controller=
image=
products=()
oci_archives=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --weaved)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      weaved=$2
      shift 2
      ;;
    --controller)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      controller=$2
      shift 2
      ;;
    --image)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      image=$2
      shift 2
      ;;
    --product)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      products+=("$2")
      shift 2
      ;;
    --oci)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      oci_archives+=("$2")
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

if [[ -z "$weaved" && -z "$controller" && -z "$image" && ${#products[@]} -eq 0 &&
  ${#oci_archives[@]} -eq 0 ]]; then
  usage
  exit 2
fi

command -v jq >/dev/null 2>&1 || fail "jq is required to inspect image artifacts"

products_file=
source_url=
if [[ ${#products[@]} -gt 0 || ${#oci_archives[@]} -gt 0 ]]; then
  script_dir=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  products_file="$script_dir/products.json"
  [[ -f "$products_file" ]] || fail "missing product catalog beside $0: $products_file"
  source_url=$(
    jq -er '.repository | select(test("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$")) | "https://github.com/\(.)"' \
      "$products_file"
  ) || fail "invalid repository in $products_file"
fi

tmp=
cleanup() {
  if [[ -n "$tmp" ]]; then
    rm -rf -- "$tmp"
  fi
}
trap cleanup EXIT
if [[ ${#oci_archives[@]} -gt 0 ]]; then
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-check-artifacts.XXXXXX")
fi

validate_image_json() {
  local path=$1
  jq -e '
    if .version != 1 then error("image version must be 1") else . end
    | if .arch != "amd64" then error("image arch must be amd64") else . end
    | if (.layers | length) == 0 then error("image must contain at least one layer") else . end
    | if ([.layers[] | select((.digest // "") == "")] | length) > 0 then
        error("every image layer must have a digest")
      else . end
    | if ((.["image-config"].Entrypoint // []) | length) == 0 then
        error("image-config.Entrypoint must be non-empty")
      else . end
    | if ((.["image-config"].User // "") | test("^(|root(:.*)?|0(:.*)?)$")) then
        error("image-config.User must be a non-root user")
      else . end
    | if ([.layers[].paths[]?.path // empty | select(startswith("/nix/store/") | not)] | length) > 0 then
        error("image layer path is outside /nix/store")
      else . end
    | if ([.layers[].paths[]?.path // empty
           | select(test("(/home/|/\\.dsh-dev|/target/|/e2e/\\.artifacts)"))] | length) > 0 then
        error("image layer path contains a local workspace or cache location")
      else . end
    | {
        version,
        arch,
        layers: (.layers | length),
        user: .["image-config"].User,
        entrypoint: .["image-config"].Entrypoint
      }
  ' "$path"
}

check_product_json() {
  local entry=$1 name path report
  [[ "$entry" == *=* ]] || fail "--product must be NAME=PATH: $entry"
  name=${entry%%=*}
  path=${entry#*=}
  [[ -n "$name" && -n "$path" ]] || fail "--product must be NAME=PATH: $entry"
  jq -er --arg name "$name" '.images[$name] // empty' "$products_file" >/dev/null ||
    fail "unknown product name: $name"
  [[ -f "$path" && -s "$path" ]] || fail "product image $name is not a non-empty file: $path"
  report=$(validate_image_json "$path") || fail "invalid image JSON for product $name: $path"
  jq -e --arg name "$name" --arg source "$source_url" '
    def store_name: sub("^/nix/store/[a-z0-9]{32}-"; "");
    ([.layers[].paths[]?.path // empty | store_name]) as $paths
    | (.["image-config"].Labels // {}) as $labels
    | (.["image-config"].Env // []) as $env
    | if ($labels["org.opencontainers.image.source"] // "") != $source then
        error("product image must declare org.opencontainers.image.source = \($source)")
      else . end
    | if ($labels["org.opencontainers.image.title"] // "") != $name then
        error("product image title label must match \($name)")
      else . end
    | if ([$env[] | select(test("^(DSH_LOCAL_API_KEY|DSH_.*_KEY|.*_API_KEY|.*_TOKEN|.*_SECRET|.*_PASSWORD)="))] | length) > 0 then
        error("product image must not bake credentials into its environment")
      else . end
    | if $name == "grimoire-kernel" then
        (if ((.["image-config"].Entrypoint // []) | join(" ") | contains("familiar-kernel")) then . else
          error("kernel image entrypoint must run familiar-kernel") end)
        | (if ((.["image-config"].ExposedPorts // {}) | length) > 0 then
            error("kernel image must not expose network ports") else . end)
        | (if ([$paths[] | select(test("^(docker|docker-buildx|docker-compose|kubectl|grimoire-controller)(-|$)"))] | length) > 0 then
            error("kernel image must not include a controller or engine client") else . end)
      else
        (if ((.["image-config"].Entrypoint // []) | join(" ") | contains("grimoire-controller")) then . else
          error("controller image entrypoint must run the packaged controller") end)
        | (if ([$paths[] | select(test("^grimoire-controller(-|$)"))] | length) == 0 then
            error("controller image is missing the packaged controller") else . end)
        | if $name == "grimoire" then
            if ([$paths[] | select(test("^(docker|docker-buildx|docker-compose|kubectl)(-|$)"))] | length) > 0 then
              error("base image must not include Docker or Kubernetes clients")
            else . end
          elif $name == "grimoire-docker" then
            (if ([$paths[] | select(test("^(docker|docker-buildx|docker-compose)(-|$)"))] | length) == 0 then
              error("docker variant is missing the Docker client") else . end)
            | (if ([$paths[] | select(test("^kubectl(-|$)"))] | length) > 0 then
              error("docker variant must not include kubectl") else . end)
          elif $name == "grimoire-kubernetes" then
            (if ([$paths[] | select(test("^kubectl(-|$)"))] | length) == 0 then
              error("kubernetes variant is missing kubectl") else . end)
            | (if ([$paths[] | select(test("^(docker|docker-buildx|docker-compose)(-|$)"))] | length) > 0 then
              error("kubernetes variant must not include the Docker client") else . end)
          else error("unexpected product name: \($name)") end
      end
  ' "$path" >/dev/null || fail "invalid product image $name: $path"
  printf 'product %s: %s\n%s\n' "$name" "$path" "$report"
}

check_oci_archive() {
  local entry=$1 name path index_json manifest_digest manifest_file config_digest config_file actual
  [[ "$entry" == *=* ]] || fail "--oci must be NAME=PATH: $entry"
  name=${entry%%=*}
  path=${entry#*=}
  [[ -n "$name" && -n "$path" ]] || fail "--oci must be NAME=PATH: $entry"
  jq -er --arg name "$name" '.images[$name] // empty' "$products_file" >/dev/null ||
    fail "unknown product name: $name"
  [[ -f "$path" && -s "$path" ]] || fail "OCI archive is not a non-empty file: $path"
  command -v tar >/dev/null 2>&1 || fail "tar is required to inspect OCI archives"
  index_json=$(tar -xOf "$path" index.json 2>/dev/null) ||
    fail "OCI archive has no readable index.json: $path"
  manifest_digest=$(
    jq -er '
      if .schemaVersion != 2 then error("OCI index schemaVersion must be 2") else . end
      | if (.manifests | length) != 1 then
          error("OCI archive must contain exactly one manifest descriptor")
        else . end
      | .manifests[0]
      | if (.mediaType != "application/vnd.oci.image.manifest.v1+json" and
            .mediaType != "application/vnd.docker.distribution.manifest.v2+json") then
          error("OCI archive descriptor must be a single image manifest")
        else . end
      | .digest
    ' <<<"$index_json"
  ) || fail "OCI archive index is not a single-manifest image: $path"
  [[ "$manifest_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "invalid manifest digest in $path"
  manifest_file="$tmp/$name.manifest.json"
  config_file="$tmp/$name.config.json"
  tar -xOf "$path" "blobs/sha256/${manifest_digest#sha256:}" >"$manifest_file" 2>/dev/null ||
    fail "OCI archive is missing its manifest blob: $path"
  actual=$(sha256sum "$manifest_file" | cut -d' ' -f1)
  [[ "$actual" == "${manifest_digest#sha256:}" ]] || fail "OCI manifest digest mismatch: $path"
  local layer size
  jq -er '.layers[] | [.digest, .size] | @tsv' "$manifest_file" >"$tmp/layers" ||
    fail "invalid OCI layers in $path"
  while IFS=$'\t' read -r layer size; do
    [[ "$layer" =~ ^sha256:[0-9a-f]{64}$ && "$size" =~ ^[0-9]+$ ]] || fail "invalid layer in $path"
    # GNU tar supplies the member size. Stream the layer without a second 500+ MiB file.
    actual=$(tar -xf "$path" "blobs/sha256/${layer#sha256:}" \
      --to-command="test \"\$TAR_SIZE\" = '$size' && sha256sum") || fail "missing or truncated OCI layer in $path"
    [[ "$actual" == "${layer#sha256:}  -" ]] || fail "invalid OCI layer in $path"
  done <"$tmp/layers"
  local contents="$tmp/$name.contents" licenses=usr/share/licenses/grimoire
  : >"$contents"
  while IFS=$'\t' read -r layer _; do
    # List only. GNU tar versions differ in how they display nix2container's leading slash.
    tar -xOf "$path" "blobs/sha256/${layer#sha256:}" | tar --absolute-names -tzf - >>"$contents" ||
      fail "cannot read OCI layer contents in $path"
  done <"$tmp/layers"
  local notice
  for notice in LICENSE THIRD_PARTY_NOTICES.md licenses/rust/COPYRIGHT-library.html; do
    grep -Fxq -e "$licenses/$notice" -e "./$licenses/$notice" -e "/$licenses/$notice" "$contents" ||
      fail "missing OCI notice: $licenses/$notice"
  done
  if [[ "$name" != grimoire-kernel ]]; then
    for notice in /licenses/hindsight-client.txt /libvips-notices.md /licenses/libvips/SOURCE.md; do
      grep -Fq "$notice" "$contents" || fail "missing OCI notice: $notice"
    done
  fi
  if grep -Eiq 'sherpa-onnx|libespeak(-ng)?\.so' "$contents"; then
    fail "unexpected speech runtime in $path"
  fi
  config_digest=$(jq -er '.config.digest' "$manifest_file") ||
    fail "OCI manifest has no config digest: $path"
  [[ "$config_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "invalid config digest in $path"
  jq -e '
    .config.mediaType == "application/vnd.oci.image.config.v1+json" or
    .config.mediaType == "application/vnd.docker.container.image.v1+json"
  ' "$manifest_file" >/dev/null ||
    fail "OCI manifest config is not an image config: $path"
  tar -xOf "$path" "blobs/sha256/${config_digest#sha256:}" >"$config_file" 2>/dev/null ||
    fail "OCI archive is missing its config blob: $path"
  actual=$(sha256sum "$config_file" | cut -d' ' -f1)
  [[ "$actual" == "${config_digest#sha256:}" ]] || fail "OCI config digest mismatch: $path"
  jq -e --arg name "$name" --arg source "$source_url" '
    if .architecture != "amd64" then error("image architecture must be amd64") else . end
    | if .os != "linux" then error("image os must be linux") else . end
    | (.config.Labels // {}) as $labels
    | (.config.Env // []) as $env
    | if ($labels["org.opencontainers.image.source"] // "") != $source then
        error("image must declare org.opencontainers.image.source = \($source)")
      else . end
    | if ($labels["org.opencontainers.image.title"] // "") != $name then
        error("image title label must match \($name)")
      else . end
    | if ((.config.User // "") | test("^(|root(:.*)?|0(:.*)?)$")) then
        error("image config user must be non-root")
      else . end
    | if ((.config.Entrypoint // []) | length) == 0 then
        error("image config entrypoint must be non-empty")
      else . end
    | if ([$env[] | select(test("^(DSH_LOCAL_API_KEY|DSH_.*_KEY|.*_API_KEY|.*_TOKEN|.*_SECRET|.*_PASSWORD)="))] | length) > 0 then
        error("image must not bake credentials into its environment")
      else . end
    | if $name == "grimoire-kernel" then
        (if ((.config.Entrypoint // []) | join(" ") | contains("familiar-kernel")) then . else
          error("kernel image entrypoint must run familiar-kernel") end)
        | (if ((.config.ExposedPorts // {}) | length) > 0 then
            error("kernel image must not expose network ports") else . end)
      else
        (if ((.config.Entrypoint // []) | join(" ") | contains("grimoire-controller")) then . else
          error("controller image entrypoint must run the packaged controller") end)
      end
  ' "$config_file" >/dev/null || fail "invalid OCI image config for $name: $path"
  printf '%s\n' "$manifest_digest"
}

if [[ -n "$weaved" ]]; then
  [[ -e "$weaved" ]] || fail "weaved output does not exist: $weaved"
  [[ -d "$weaved" ]] || fail "weaved output is not a directory: $weaved"
  [[ -x "$weaved/bin/weaved" ]] || fail "missing executable bin/weaved in $weaved"
fi

if [[ -n "$controller" ]]; then
  [[ -e "$controller" ]] || fail "controller output does not exist: $controller"
  [[ -d "$controller" ]] || fail "controller output is not a directory: $controller"
  [[ -x "$controller/bin/grimoire-controller" ]] ||
    fail "missing executable bin/grimoire-controller in $controller"
fi

if [[ -n "$image" ]]; then
  [[ -f "$image" && -s "$image" ]] || fail "image output is not a non-empty file: $image"
  image_report=$(validate_image_json "$image") || fail "invalid image JSON: $image"
  printf 'weaved: %s\ncontroller: %s\nimage: %s\n%s\n' \
    "${weaved:-none}" "${controller:-none}" "$image" "$image_report"
fi

if [[ ${#products[@]} -gt 0 ]]; then
  for entry in "${products[@]}"; do
    check_product_json "$entry"
  done
fi

if [[ ${#oci_archives[@]} -gt 0 ]]; then
  for entry in "${oci_archives[@]}"; do
    check_oci_archive "$entry"
  done
fi
