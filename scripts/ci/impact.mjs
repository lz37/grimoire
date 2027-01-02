import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { publishedPackages } from '../portable/plugin-package.mjs'
import { root as repo, workspaceDependencies } from '../portable/workspace.mjs'

import products from './products.json' with { type: 'json' }

const [controller, node] = products.archives
const [plugin] = products.plugins
const kernel = 'grimoire-kernel'
const images = Object.keys(products.images)
const controllerImages = images.filter((name) => name !== kernel)
const controllerNix = [...controllerImages, 'grimoire-controller']
const nix = [...controllerNix, kernel, 'weaved']
const archives = (name) =>
  Object.entries(products.platforms).map(([platform, ext]) => `${name}-${platform}.${ext}`)
const controllers = archives(controller)
const nodes = archives(node)
const portable = [...controllers, ...nodes]
const linux = portable.filter((file) => file.includes('-linux-'))
const windows = portable.filter((file) => file.includes('-windows-'))
const js = [...publishedPackages, ...controllers, ...controllerNix]
const rust = [...portable, ...nix, plugin]
const all = [...portable, ...nix, ...publishedPackages]

// Inputs shared by multiple outputs. Public package tarballs and the controllers
// they help assemble are deliberately separate: a README ships only in the former.
const inputs = new Map([
  ['README.md', [plugin]],
  ['LICENSE', all],
  ['THIRD_PARTY_NOTICES.md', [...portable, ...controllerImages, plugin]],
  ['package.json', [...js, ...nodes]],
  ...['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'].map((path) => [path, rust]),
  ...['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'tsconfig.base.json'].map((path) => [
    path,
    js,
  ]),
  ...['flake.nix', 'flake.lock', 'nix/toolchain.nix'].map((path) => [
    path,
    [...linux, ...publishedPackages, ...nix],
  ]),
  ['nix/image.nix', controllerImages],
  ['nix/kernel-image.nix', [kernel]],
  ['nix/docker-image.nix', ['grimoire-docker']],
  ['nix/kubernetes-image.nix', ['grimoire-kubernetes']],
  ['nix/notices.nix', images],
  ['nix/packages.nix', nix],
  ['nix/rust.nix', nix],
  ...[
    'controller.nix',
    'plugin.nix',
    'host-bundle.nix',
    'workspace.nix',
    'pnpm-deps.nix',
    'pnpm-deps.sha256',
  ].map((file) => [`nix/${file}`, controllerNix]),
  ['nix/devshells.nix', [...linux, ...publishedPackages]],
  ['scripts/ci/products.json', all],
  ['scripts/ci/candidate.mjs', [...portable, ...publishedPackages]],
  ['scripts/ci/with-devshell.sh', [...linux, ...publishedPackages]],
  ['scripts/ci/package-linux.sh', [...linux, ...publishedPackages]],
  ['scripts/ci/windows-ci.ps1', [...windows, plugin]],
  ['scripts/ci/export-image.sh', images],
  ['scripts/windows/grimoire-controller.cmd', [windows[0]]],
  ['scripts/portable/pack.mjs', publishedPackages],
  ['scripts/portable/plugin-package.mjs', publishedPackages],
  ['scripts/portable/inputs.mjs', [...portable, ...publishedPackages]],
  ['scripts/portable/stage-workspace.mjs', [...controllers, ...publishedPackages]],
  ['scripts/portable/workspace.mjs', [...controllers, ...publishedPackages, ...controllerImages]],
  ['scripts/portable/prune-runtime.mjs', [...controllers, ...controllerNix]],
  ['scripts/portable/notices.mjs', [...portable, ...images, plugin]],
  ['scripts/portable/native-notices.mjs', [...controllers, ...controllerNix, plugin]],
  [
    'scripts/portable/licenses/hindsight.txt',
    [...controllers, ...controllerImages, plugin, products.extension],
  ],
  ['scripts/portable/linux-node.sha256', [linux[0]]],
  ['scripts/portable/linux-launcher.sh', [linux[0]]],
  ['scripts/portable/linux-elf.mjs', linux],
])

function sharedInputs(path) {
  if (inputs.has(path)) return inputs.get(path)
  if (path.startsWith('patches/')) return js
  if (path.startsWith('scripts/windows/')) return [...windows, plugin]
  if (path.startsWith('scripts/portable/licenses/libvips/'))
    return [...controllers, ...controllerNix]
  if (path.endsWith('.md')) return []
  if (path.startsWith('scripts/portable/licenses/')) return [...portable, ...images, plugin]
  if (/^scripts\/portable\/(?:assemble|prepare)\.mjs$/u.test(path))
    return [...controllers, ...products.plugins]
  if (path.startsWith('scripts/portable/')) return controllers
  return []
}

// Load both source trees' manifest edges. The old tree needs only manifests;
// changed paths (including deleted files) never have to exist on disk.
function workspace(root, previousRoot) {
  const consumers = new Map()
  const shipped = new Map()
  for (const tree of previousRoot ? [root, previousRoot] : [root]) {
    const dir = join(tree, 'packages')
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifest = JSON.parse(readFileSync(join(dir, entry.name, 'package.json'), 'utf8'))
      const files = shipped.get(entry.name) ?? new Set()
      for (const file of manifest.files ?? []) files.add(file)
      shipped.set(entry.name, files)
      for (const dependency of workspaceDependencies(manifest)) {
        const users = consumers.get(dependency) ?? new Set()
        users.add(entry.name)
        consumers.set(dependency, users)
      }
    }
  }
  return { consumers, shipped }
}

function isTest(path) {
  return /(?:^|\/)(?:tests?|__tests__)\/|(?:^|[/_])(?:tests?|test_support|test_fixtures|test_server)\.rs$|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(
    path,
  )
}

// The kernel is a separate executable. The remaining shared crates feed the
// node and the controller's generated protocol / WASM, except native-only code.
function rustInputs(crate, file) {
  if (file !== 'Cargo.toml' && file !== 'build.rs' && !file.startsWith('src/')) return []
  if (crate === 'familiar-kernel') {
    if (file.startsWith('src/appcontainer')) return [windows[0], plugin]
    if (file.startsWith('src/confinement')) return [linux[0], plugin, ...controllerNix, kernel]
    return [...controllers, plugin, ...controllerNix, kernel]
  }
  const wasm = [...controllers, plugin, ...controllerNix]
  if (
    /^src\/wasm(?:\.rs|\/)/u.test(file) ||
    (crate === 'sigil-protocol' && /^src\/(?:export|bin)\//u.test(file)) ||
    (crate === 'magehand' && /^src\/(?:help|parse|schema)(?:\.rs|\/)/u.test(file))
  )
    return wasm
  if (
    crate === 'weaved' ||
    crate === 'image-core' ||
    (crate === 'magehand' && file.startsWith('src/native/'))
  ) {
    if (/\/(?:windows|powershell)(?:\.rs|\/)/u.test(file)) return [windows[1]]
    if (
      /\/unix(?:\.rs|\/)|^src\/shell\/resident\/(?:process\.rs|supervisor\.rs|driver\.bash)$/u.test(
        file,
      )
    )
      return [linux[1], 'weaved']
    return [...nodes, 'weaved']
  }
  return [...wasm, ...nodes, 'weaved']
}

export function impacted(paths, { root = repo, previousRoot } = {}) {
  const { consumers, shipped } = workspace(root, previousRoot)
  const reasons = {}
  const include = (items, reason) => {
    for (const id of items) reasons[id] ??= reason
  }
  const visited = new Set()
  function propagate(name, reason) {
    if (visited.has(name)) return
    visited.add(name)
    if (publishedPackages.includes(name)) include([name], reason)
    if (products.plugins.includes(name)) include([...controllers, ...controllerNix], reason)
    for (const consumer of consumers.get(name) ?? [])
      propagate(consumer, `${consumer} depends on ${name}: ${reason}`)
  }
  for (const path of paths) {
    if (isTest(path)) continue
    const [, name, file] = /^(?:packages|crates)\/([^/]+)\/(.+)$/u.exec(path) ?? []
    if (name && path.startsWith('packages/')) {
      if (file === 'README.md') {
        if (name !== plugin && publishedPackages.includes(name)) include([name], path)
      } else if (
        /^(?:src\/|client\/|scripts\/build\.ts$|tsconfig\.build\.json$|package\.json$)/u.test(
          file,
        ) ||
        shipped
          .get(name)
          ?.values()
          .some((entry) => file === entry || file.startsWith(`${entry}/`))
      )
        propagate(name, path)
    } else if (name) include(rustInputs(name, file), path)
    else if (/^(?:PklProject(?:\.deps\.json)?$|conformance\/tools\/)/u.test(path))
      propagate('arcanist', path)
    else if (/^conformance\/(?:build-wasm|check-wasm-toolchain)\.ts$/u.test(path))
      propagate(plugin, path)
    else include(sharedInputs(path), path)
  }
  const chosen = (items) => items.filter((id) => Object.hasOwn(reasons, id)).toSorted()
  return {
    archives: chosen(portable),
    packages: chosen(publishedPackages),
    images: chosen(images),
    cache: chosen(['weaved', 'grimoire-controller']),
    reasons,
  }
}
