import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { candidate } from '../ci/candidate.mjs'

import { pruneRuntime } from './prune-runtime.mjs'
import { plugins, root, runtimePackages } from './workspace.mjs'

const [directory] = process.argv.slice(2)
if (!directory) throw new Error('Usage: node scripts/portable/assemble.mjs <prepared directory>')
const dest = resolve(directory)
const modules = join(dest, 'node_modules')
pruneRuntime(modules)

const hostPath = join(modules, '@deepseek-ai', 'dsh', 'package.json')
const host = JSON.parse(readFileSync(hostPath, 'utf8'))
const prepared = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'))
if (prepared.name !== 'grimoire-controller' || host.version !== prepared.dependencies[host.name]) {
  throw new Error('Expected a pinned portable dsh installation')
}

const { version: pluginVersion } = candidate()
for (const name of plugins) runtimePackages.get(name).version = pluginVersion
for (const [name, manifest] of runtimePackages) {
  const from = join(root, 'packages', name)
  const to = join(modules, name)
  mkdirSync(to)
  for (const item of manifest.files) {
    cpSync(join(from, item), join(to, item), {
      recursive: true,
      filter: (source) => !source.endsWith('.map'),
    })
  }
  delete manifest.devDependencies
  delete manifest.scripts
  for (const [key, version] of Object.entries(manifest.dependencies ?? {})) {
    if (version.startsWith('workspace:'))
      manifest.dependencies[key] = runtimePackages.get(key).version
  }
  writeFileSync(join(to, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
}

// Never write through a package manager's hardlink to its content store.
function replace(file, content) {
  rmSync(file)
  writeFileSync(file, content)
}

// The managed profiles load the installation's plugins, not a second copy
// installed in the user's state. As in the Nix controller, boot must fail
// before inference if a selected plugin fails to activate.
for (const name of plugins) host.dependencies[name] = runtimePackages.get(name).version
replace(hostPath, JSON.stringify(host, null, 2) + '\n')
const boot = join(modules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
const marker = '\n\tconst failures = await inactiveEntries(ctx);'
const parts = readFileSync(boot, 'utf8').split(marker)
if (parts.length !== 2) throw new Error('Unsupported dsh required-startup contract')
// The stock audit skips disabled and absent entries. Consult the final loader
// tree, after home and operator overlays, not only the source bundle patches.
const audit = `
  for (const [id, name] of controllerEntries) {
    requiredStartupEntryIds.add(id);
    if (failures.some(failure => failure.id === id)) continue;
    const active = Array.from(ctx.loader.entries()).some(entry =>
      entry.options.id === id && entry.options.name === name &&
      !entry.disabled && entry.fiber?.state === FIBER_ACTIVE);
    if (!active) throw new Error('Missing or disabled required plugin: ' + id);
  }
`
replace(boot, parts.join(marker + audit) + '\nexport const controllerEntries = new Map();\n')

for (const item of ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json']) {
  rmSync(join(modules, item), { recursive: true, force: true })
}
for (const item of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) rmSync(join(dest, item))
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  copyFileSync(join(root, file), join(dest, file))
}
copyFileSync(join(import.meta.dirname, 'launch.mjs'), join(dest, 'launch.mjs'))
const helpers = join(import.meta.dirname, 'launcher')
cpSync(helpers, join(dest, 'launcher'), { recursive: true })

if (process.platform === 'win32') {
  const executable = join(modules, 'dsh-grimoire', 'lib', 'kernel', 'familiar-kernel.exe')
  if (!existsSync(executable)) throw new Error('Windows Familiar was not built')
  copyFileSync(process.execPath, join(dest, 'node.exe'))
  copyFileSync(join(dirname(process.execPath), 'LICENSE'), join(dest, 'LICENSE.node'))
  const cmd = readFileSync(join(root, 'scripts', 'windows', 'grimoire-controller.cmd'), 'utf8')
  writeFileSync(join(dest, 'grimoire-controller.cmd'), cmd.replaceAll(/\r?\n/gu, '\r\n'))
}
