#!/usr/bin/env bash
set -euo pipefail

shell=default
if [[ ${1:-} == --plugins ]]; then
  shell=plugins
  shift
fi
if [[ $# -eq 0 ]]; then
  echo "usage: $0 [--plugins] <command> [args...]" >&2
  exit 2
fi

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"

tmp=$(mktemp -d "${TMPDIR:-/tmp}/grimoire-ci-devshell.XXXXXX")
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

candidate="$tmp/candidate"
copied_paths="$tmp/copied-paths"
bash "$repo_root/scripts/ci/prepare-candidate.sh" --list "$copied_paths" "$candidate" >/dev/null

root_file="$tmp/devenv-root"
printf '%s' "$candidate" >"$root_file"

cd "$candidate"
nix develop --no-update-lock-file \
  --override-input devenv-root "file+file://$root_file" \
  "path:$candidate#$shell" \
  -c "$@"

# Compare every copied tracked/declared path against the original checkout
# before the temporary snapshot is removed. Generated ignored outputs are not
# in the list; any source, guide, lock or test-file change is caught here.
while IFS= read -r -d '' path; do
  source_path="$repo_root/$path"
  candidate_path="$candidate/$path"

  if [[ ! -e "$candidate_path" && ! -L "$candidate_path" ]]; then
    echo "verification removed candidate path: $path" >&2
    exit 1
  fi

  if [[ -L "$source_path" || -L "$candidate_path" ]]; then
    if [[ ! -L "$source_path" || ! -L "$candidate_path" ]] ||
      [[ "$(readlink -- "$source_path")" != "$(readlink -- "$candidate_path")" ]]; then
      echo "verification changed symlink: $path" >&2
      exit 1
    fi
    continue
  fi

  if [[ ! -f "$candidate_path" ]] || ! cmp -s -- "$source_path" "$candidate_path"; then
    echo "verification modified candidate path: $path" >&2
    exit 1
  fi

  source_exec=0
  if [[ -x "$source_path" ]]; then
    source_exec=1
  fi
  candidate_exec=0
  if [[ -x "$candidate_path" ]]; then
    candidate_exec=1
  fi
  if [[ "$source_exec" != "$candidate_exec" ]]; then
    echo "verification changed executable bit: $path" >&2
    exit 1
  fi
done <"$copied_paths"
