#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: prepare-candidate.sh [--include PATH]... [--list FILE] <destination-directory>
EOF
}

fail() {
  echo "candidate: $*" >&2
  exit 1
}

destination=
list_file=
includes=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --include)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      includes+=("$2")
      shift 2
      ;;
    --list)
      [[ $# -ge 2 ]] || {
        usage
        exit 2
      }
      list_file=$2
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "unknown option: $1" >&2
      usage
      exit 2
      ;;
    *)
      if [[ -n "$destination" ]]; then
        usage
        exit 2
      fi
      destination=$1
      shift
      ;;
  esac
done

if [[ -z "$destination" ]]; then
  usage
  exit 2
fi

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
manifest="$repo_root/scripts/ci/candidate-inputs.txt"
[[ -f "$manifest" ]] || fail "missing declared candidate inputs manifest: $manifest"

if [[ -e "$destination" ]]; then
  if [[ ! -d "$destination" ]]; then
    fail "candidate destination is not a directory: $destination"
  fi
  if [[ -L "$destination" || -n "$(find "$destination" -mindepth 1 -print -quit)" ]]; then
    fail "candidate destination must be a real empty directory: $destination"
  fi
fi
mkdir -p -- "$destination"

if [[ -n "$list_file" ]]; then
  mkdir -p -- "$(dirname -- "$list_file")"
  : >"$list_file"
fi

copy_path() {
  local path=$1
  local parent=${path%/*}
  if [[ "$parent" == "$path" ]]; then
    parent=.
  fi
  mkdir -p -- "$destination/$parent"
  cp -pP -- "$repo_root/$path" "$destination/$path"
  if [[ -n "$list_file" ]]; then
    printf '%s\0' "$path" >>"$list_file"
  fi
}

is_local_artifact() {
  local path=$1
  case "$path" in
    .env | .env.* | */.env | */.env.* | *.tar | *.tar.gz | *.tgz | *.oci | *.sqlite3 | *.sqlite3-* | *.pem | *.key)
      return 0
      ;;
  esac
  return 1
}

validate_entry() {
  local entry=$1
  case "$entry" in
    "" | "." | ".." | /* | ../* | */.. | */../*)
      fail "invalid declared candidate path: $entry"
      ;;
  esac
}

add_untracked_entry() {
  local entry=$1
  entry=${entry%/}
  validate_entry "$entry"

  if [[ -d "$repo_root/$entry" && ! -L "$repo_root/$entry" ]]; then
    local path
    while IFS= read -r -d '' path; do
      if is_local_artifact "$path"; then
        echo "skipping local artifact: $path" >&2
        continue
      fi
      copy_path "$path"
    done < <(git -C "$repo_root" ls-files -z --others --exclude-standard -- "$entry")
    return
  fi

  if [[ ! -e "$repo_root/$entry" && ! -L "$repo_root/$entry" ]]; then
    return
  fi

  if git -C "$repo_root" ls-files --error-unmatch -- "$entry" >/dev/null 2>&1; then
    return
  fi
  if git -C "$repo_root" check-ignore -q -- "$entry"; then
    return
  fi
  if is_local_artifact "$entry"; then
    echo "skipping local artifact: $entry" >&2
    return
  fi
  copy_path "$entry"
}

# Always include every tracked file: existing source, tests, agent guides and
# documentation checked by the workflows remain part of the candidate.
while IFS= read -r -d '' path; do
  if [[ -e "$repo_root/$path" || -L "$repo_root/$path" ]]; then
    copy_path "$path"
  fi
done < <(git -C "$repo_root" ls-files -z --cached)

# Include only untracked files explicitly declared under source inputs, plus
# explicit --include paths supplied by the caller.
while IFS= read -r line || [[ -n "$line" ]]; do
  line=${line%$'\r'}
  if [[ -z "$line" || "$line" == \#* ]]; then
    continue
  fi
  add_untracked_entry "$line"
done <"$manifest"

for entry in "${includes[@]}"; do
  add_untracked_entry "$entry"
done

if [[ ! -f "$destination/flake.nix" || ! -f "$destination/flake.lock" ]]; then
  fail "candidate snapshot is missing flake.nix or flake.lock"
fi

echo "prepared candidate snapshot at $destination"
