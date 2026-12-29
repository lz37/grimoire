#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "usage: $0 <artifact directory>" >&2
  exit 2
fi
unset NODE_OPTIONS NODE_PATH
scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
bash "$scripts/allow-bwrap.sh"
# Stock dsh's native add-on depends on the official Node build, not just its
# version. Keep the distro loader used by both Node and the installed kernel.
runtime=$(mktemp -d)
trap 'rm -rf -- "$runtime"' EXIT
tar -xzf "$1/grimoire-linux-x64.tar.gz" -C "$runtime" --occurrence=1 ./node
PATH="$runtime:$PATH" "$runtime/node" "$scripts/check-plugins.mjs" "$1"
