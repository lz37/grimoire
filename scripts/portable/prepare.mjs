import { execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { plugins, root, runtimePackages } from './workspace.mjs'

// The standalone dsh installation is NOT the dev workspace. Give it its own
// lock and one hoisted runtime so plugin peers share the host's Cordis.
const [directory, option] = process.argv.slice(2)
if (!directory || (option && option !== '--update-lock')) {
  throw new Error('Usage: node scripts/portable/prepare.mjs <new directory> [--update-lock]')
}
const destination = resolve(directory)
const dsh = runtimePackages.get(plugins[0]).engines.dsh
const dependencies = { '@deepseek-ai/dsh': dsh }
for (const { name, engines, dependencies: deps, peerDependencies } of runtimePackages.values()) {
  if (engines?.dsh && engines.dsh !== dsh) throw new Error(`dsh pin mismatch in ${name}`)
  for (const declarations of [peerDependencies, deps]) {
    for (const [key, version] of Object.entries(declarations ?? {})) {
      if (version.startsWith('workspace:')) continue
      if (Object.hasOwn(dependencies, key) && dependencies[key] !== version) {
        throw new Error(`Conflicting portable dependency: ${key}`)
      }
      dependencies[key] = version
    }
  }
}
const { devEngines, engines } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url)),
)
const manifest = { name: 'grimoire-controller', private: true, engines, devEngines, dependencies }
mkdirSync(destination)
writeFileSync(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
// Preserve workspace overrides and release-age exceptions when resolving a
// new portable lock, without copying unrelated package-manager settings.
const workspaceSetting = (key) =>
  JSON.parse(execSync(`pnpm config get --json ${key}`, { cwd: root }))
const workspace = {
  packages: ['.'],
  nodeLinker: 'hoisted',
  autoInstallPeers: true,
  overrides: workspaceSetting('overrides'),
  minimumReleaseAgeExclude: workspaceSetting('minimumReleaseAgeExclude'),
}
writeFileSync(join(destination, 'pnpm-workspace.yaml'), JSON.stringify(workspace) + '\n')
if (!option) {
  copyFileSync(new URL('pnpm-lock.yaml', import.meta.url), join(destination, 'pnpm-lock.yaml'))
}
