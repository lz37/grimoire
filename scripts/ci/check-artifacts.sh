#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: check-artifacts.sh --weaved PATH --controller PATH --image PATH
EOF
}

fail() {
  echo "artifact check failed: $*" >&2
  exit 1
}

weaved=
controller=
image=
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

if [[ -z "$weaved" || -z "$controller" || -z "$image" ]]; then
  usage
  exit 2
fi

[[ -e "$weaved" ]] || fail "weaved output does not exist: $weaved"
[[ -d "$weaved" ]] || fail "weaved output is not a directory: $weaved"
[[ -x "$weaved/bin/weaved" ]] || fail "missing executable bin/weaved in $weaved"

[[ -e "$controller" ]] || fail "controller output does not exist: $controller"
[[ -d "$controller" ]] || fail "controller output is not a directory: $controller"
[[ -x "$controller/bin/grimoire-controller" ]] ||
  fail "missing executable bin/grimoire-controller in $controller"

[[ -f "$image" && -s "$image" ]] || fail "image output is not a non-empty file: $image"
command -v jq >/dev/null 2>&1 || fail "jq is required to inspect the image JSON"

image_report=$(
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
  ' "$image"
) || fail "invalid image JSON: $image"

printf 'weaved: %s\ncontroller: %s\nimage: %s\n%s\n' \
  "$weaved" "$controller" "$image" "$image_report"
