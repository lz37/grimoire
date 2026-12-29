#!/bin/sh
set -eu

PATH=/usr/bin:/bin
root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
export PATH="$root:$PATH"
unset NODE_OPTIONS NODE_PATH LD_LIBRARY_PATH LD_PRELOAD LD_AUDIT
exec "$root/node" "$root/launch.mjs" "$@"
