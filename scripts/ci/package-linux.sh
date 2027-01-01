#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || $1 != /* || ( -v GRIMOIRE_CANDIDATE && $GRIMOIRE_CANDIDATE != /* ) ]]; then
  echo "usage: [GRIMOIRE_CANDIDATE=/path/to/identity.json] $0 /absolute/output" >&2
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
platform=linux-x64
metadata=$(node --input-type=module --eval '
  import products from "./scripts/ci/products.json" with { type: "json" }
  import { candidate } from "./scripts/ci/candidate.mjs"
  const { node, epoch } = candidate()
  console.log(node, epoch, products.platforms["linux-x64"], `${products.extension}-build`, ...products.archives)
')
read -r node_version epoch extension extension_stage_name archive_names <<< "$metadata"
read -ra products <<< "$archive_names $extension_stage_name"

artifact() {
  printf '%s-%s.%s' "$1" "$platform" "$extension"
}
for product in "${products[@]}"; do
  if [[ -e "$out/$(artifact "$product")" || -L "$out/$(artifact "$product")" ]]; then
    echo "refusing to overwrite $(artifact "$product")" >&2
    exit 1
  fi
done
mkdir -p -- "$out"
stage=$(mktemp -d -- "$out/.grimoire-linux.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
controller="$stage/grimoire"
node_stage="$stage/weaved"
extension_stage="$stage/$extension_stage_name"

# Use the published Node build, not the devshell's Nix-linked executable.
node_dist="node-v${node_version}-linux-x64"
node_archive="$node_dist.tar.xz"
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  -o "$stage/$node_archive" "https://nodejs.org/dist/v${node_version}/$node_archive"
(cd "$stage" && sha256sum --check "$root/scripts/portable/linux-node.sha256")
tar -xJf "$stage/$node_archive" -C "$stage" "$node_dist/bin/node" "$node_dist/LICENSE"

# Zig uses a versioned GNU sysroot only for the shipped native targets. Host
# tools and WASM keep the workspace's pinned toolchain and build commands.
target=x86_64-unknown-linux-gnu
glibc=2.28
cargo_home=${CARGO_HOME:-$HOME/.cargo}
rust_flags=("--remap-path-prefix=$HOME=/builder" "--remap-path-prefix=$root=/workspace"
  "--remap-path-prefix=$cargo_home=/cargo")
if [[ -n ${RUSTUP_HOME:-} ]]; then
  rust_flags+=("--remap-path-prefix=$RUSTUP_HOME=/rustup")
fi
printf -v encoded_flags '%s\x1f' "${rust_flags[@]}"
export CARGO_ENCODED_RUSTFLAGS=${encoded_flags%$'\x1f'}
export SOURCE_DATE_EPOCH=$epoch

file_prefix_map() {
  local prefix=${1//\\/\\\\}
  prefix=${prefix//\"/\\\"}
  printf ' "-ffile-prefix-map=%s=%s"' "$prefix" "$2"
}
(
  # Proc macros and build scripts still execute in Nix on the builder.
  host=${CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER:?run in the pinned Nix devshell}
  unset CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER
  # C sources can retain their build paths in assertion messages too.
  CFLAGS_x86_64_unknown_linux_gnu=$(file_prefix_map "$root" /workspace; file_prefix_map "$cargo_home" /cargo)
  export CC_SHELL_ESCAPED_FLAGS=1 CFLAGS_x86_64_unknown_linux_gnu
  cargo zigbuild -Zhost-config -Ztarget-applies-to-host --config 'target-applies-to-host=false' \
    --config "host.linker=\"$host\"" --locked --release --target "$target.$glibc" \
    --target-dir "$root/target" -p weaved -p familiar-kernel
)
release="$root/target/$target/release"

pnpm install --frozen-lockfile --ignore-scripts --prefer-offline
GRIMOIRE_BUILD_KERNEL="$release/familiar-kernel" GRIMOIRE_BUILD_KERNEL_PORTABLE=1 \
  pnpm --filter 'dsh-grimoire...' --filter 'dsh-scribe...' --filter 'dsh-modify-memory...' \
    --filter 'omp-legendlore...' run build
node scripts/portable/stage-workspace.mjs "$extension_stage"

mkdir -- "$node_stage"
install -m 0755 -- "$release/weaved" "$node_stage/weaved"
node scripts/portable/prepare.mjs "$controller"
pnpm --dir "$controller" install --frozen-lockfile --ignore-scripts --prefer-offline
node scripts/portable/assemble.mjs "$controller"
mv -T -- "$stage/$node_dist/bin/node" "$controller/node"
mv -T -- "$stage/$node_dist/LICENSE" "$controller/LICENSE.node"
chmod 0755 -- "$controller/node"
chmod 0644 -- "$controller/LICENSE.node"
install -m 0755 -- scripts/portable/linux-launcher.sh "$controller/grimoire-controller"
node scripts/portable/linux-elf.mjs "$node_stage" "$controller" "$glibc"
zig=$(realpath -e -- "$(command -v zig)")
GRIMOIRE_BUILD_ZIG_LIB_DIR="${zig%/bin/zig}/lib/zig" \
  node scripts/portable/notices.mjs "$node_stage" "$controller"
node scripts/ci/candidate.mjs stamp "$node_stage" "$controller" "$extension_stage"
find "$node_stage" "$controller" "$extension_stage" -type d ! -perm -u=w -exec chmod u+w -- {} +

for product in "${products[@]}"; do
  tar -C "$stage/$product" --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner \
    -czf "$stage/$(artifact "$product")" .
done
for product in "${products[@]}"; do
  name=$(artifact "$product")
  ln -T -- "$stage/$name" "$out/$name"
  sha256sum -- "$out/$name"
done
