#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || $1 != /* || ( -v GRIMOIRE_CANDIDATE && $GRIMOIRE_CANDIDATE != /* ) ]]; then
  echo "usage: [GRIMOIRE_SELECTION=/path/to/selection.json] [GRIMOIRE_CANDIDATE=/path/to/identity.json] $0 /absolute/output" >&2
  exit 2
fi
out=$1
root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$root"

if [[ $(uname -sm) != 'Linux x86_64' ]]; then
  echo 'Linux portable packaging requires an x86_64 Linux devshell' >&2
  exit 1
fi

unset NODE_OPTIONS NODE_PATH
export LC_ALL=C
umask 022
metadata=$(node scripts/portable/inputs.mjs linux)
[[ -n "$metadata" ]] || exit 0
read -r node_version epoch controller_archive node_archive plugin_archive extension_archive kernel extension_root dsh_roots <<< "$metadata"
read -ra dsh <<< "$dsh_roots"

for name in "$controller_archive" "$node_archive" "$plugin_archive" "$extension_archive"; do
  [[ "$name" != '-' ]] || continue
  if [[ -e "$out/$name" || -L "$out/$name" ]]; then
    echo "refusing to overwrite $name" >&2
    exit 1
  fi
done
mkdir -p -- "$out"
stage=$(mktemp -d -- "$out/.grimoire-linux.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
export SOURCE_DATE_EPOCH=$epoch

# Zig uses a versioned GNU sysroot only for the shipped native targets. Host
# tools and WASM keep the workspace's pinned toolchain and build commands.
target=x86_64-unknown-linux-gnu
glibc=2.28
release="$root/target/$target/release"
native=()
if [[ "$node_archive" != '-' ]]; then native+=(-p weaved); fi
if [[ "$kernel" == 1 ]]; then native+=(-p familiar-kernel); fi
file_prefix_map() {
  local prefix=${1//\\/\\\\}
  prefix=${prefix//\"/\\\"}
  printf ' "-ffile-prefix-map=%s=%s"' "$prefix" "$2"
}
if ((${#native[@]})); then
  cargo_home=${CARGO_HOME:-$HOME/.cargo}
  rust_flags=("--remap-path-prefix=$HOME=/builder" "--remap-path-prefix=$root=/workspace"
    "--remap-path-prefix=$cargo_home=/cargo")
  if [[ -n ${RUSTUP_HOME:-} ]]; then
    rust_flags+=("--remap-path-prefix=$RUSTUP_HOME=/rustup")
  fi
  printf -v encoded_flags '%s\x1f' "${rust_flags[@]}"
  export CARGO_ENCODED_RUSTFLAGS=${encoded_flags%$'\x1f'}
  (
    # Proc macros and build scripts still execute in Nix on the builder.
    host=${CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER:?run in the pinned Nix devshell}
    unset CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER
    # C sources can retain their build paths in assertion messages too.
    CFLAGS_x86_64_unknown_linux_gnu=$(file_prefix_map "$root" /workspace; file_prefix_map "$cargo_home" /cargo)
    export CC_SHELL_ESCAPED_FLAGS=1 CFLAGS_x86_64_unknown_linux_gnu
    cargo zigbuild -Zhost-config -Ztarget-applies-to-host --config 'target-applies-to-host=false' \
      --config "host.linker=\"$host\"" --locked --release --target "$target.$glibc" \
      --target-dir "$root/target" "${native[@]}"
  )
fi

filters=()
for name in "${dsh[@]}"; do filters+=(--filter "$name..."); done
if [[ "$extension_root" != '-' ]]; then filters+=(--filter "$extension_root..."); fi
if ((${#filters[@]})); then
  # Include root tools such as tsc without selecting unrelated workspace packages.
  pnpm --workspace-root "${filters[@]}" install --frozen-lockfile --ignore-scripts --prefer-offline
  if [[ "$kernel" == 1 ]]; then
    export GRIMOIRE_BUILD_KERNEL="$release/familiar-kernel" GRIMOIRE_BUILD_KERNEL_PORTABLE=1
  fi
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false pnpm "${filters[@]}" run build
fi

archives=()
stages=()
add_stage() {
  archives+=("$1")
  stages+=("$2")
}
node_stage=-
controller=-
plugin_stage=-
if [[ "$node_archive" != '-' ]]; then
  node_stage="$stage/weaved"
  mkdir -- "$node_stage"
  install -m 0755 -- "$release/weaved" "$node_stage/weaved"
  add_stage "$node_archive" "$node_stage"
fi
if [[ "$controller_archive" != '-' ]]; then
  controller="$stage/grimoire"
  # Use the published Node build, not the devshell's Nix-linked executable.
  node_dist="node-v${node_version}-linux-x64"
  dist_archive="$node_dist.tar.xz"
  curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$stage/$dist_archive" "https://nodejs.org/dist/v${node_version}/$dist_archive"
  (cd "$stage" && sha256sum --check "$root/scripts/portable/linux-node.sha256")
  tar -xJf "$stage/$dist_archive" -C "$stage" "$node_dist/bin/node" "$node_dist/LICENSE"
  node scripts/portable/prepare.mjs "$controller"
  pnpm --dir "$controller" install --frozen-lockfile --ignore-scripts --prefer-offline
  node scripts/portable/assemble.mjs "$controller"
  mv -T -- "$stage/$node_dist/bin/node" "$controller/node"
  mv -T -- "$stage/$node_dist/LICENSE" "$controller/LICENSE.node"
  chmod 0755 -- "$controller/node"
  chmod 0644 -- "$controller/LICENSE.node"
  install -m 0755 -- scripts/portable/linux-launcher.sh "$controller/grimoire-controller"
  add_stage "$controller_archive" "$controller"
elif [[ "$plugin_archive" != '-' ]]; then
  plugin_stage="$stage/plugins"
  node scripts/portable/stage-workspace.mjs "$plugin_stage" "${dsh[@]}"
  add_stage "$plugin_archive" "$plugin_stage"
fi
if [[ "$extension_archive" != '-' ]]; then
  extension_stage="$stage/extension"
  node scripts/portable/stage-workspace.mjs "$extension_stage"
  add_stage "$extension_archive" "$extension_stage"
fi

if ((${#native[@]})); then
  kernel_input=-
  if [[ "$kernel" == 1 ]]; then kernel_input=$plugin_stage; fi
  node scripts/portable/linux-elf.mjs "$node_stage" "$controller" "$glibc" "$kernel_input"
  zig=$(realpath -e -- "$(command -v zig)")
  GRIMOIRE_BUILD_ZIG_LIB_DIR="${zig%/bin/zig}/lib/zig" \
    node scripts/portable/notices.mjs "$node_stage" "$controller" "$kernel_input"
fi
node scripts/ci/candidate.mjs stamp "${stages[@]}"
find "${stages[@]}" -type d ! -perm -u=w -exec chmod u+w -- {} +

for i in "${!stages[@]}"; do
  tar -C "${stages[$i]}" --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner \
    -czf "$stage/${archives[$i]}" .
done
for name in "${archives[@]}"; do
  ln -T -- "$stage/$name" "$out/$name"
  sha256sum -- "$out/$name"
done
