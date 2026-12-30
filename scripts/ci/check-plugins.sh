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
# Nix ldd reports store libraries the distro loader cannot find inside the sandbox.
# Keep the pinned pnpm, PostgreSQL and bubblewrap from the build environment.
test -x /usr/bin/ldd
ln -s /usr/bin/ldd "$runtime/ldd"
PATH="$runtime:$PATH" "$runtime/node" "$scripts/check-plugins.mjs" "$1"
