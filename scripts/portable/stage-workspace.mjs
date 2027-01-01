import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { candidate } from '../ci/candidate.mjs'
import products from '../ci/products.json' with { type: 'json' }

import { collectWorkspacePackages, root } from './workspace.mjs'

export function stageWorkspacePackages(packages, entrypoints, modules, version) {
  for (const name of entrypoints) packages.get(name).version = version
  for (const [name, manifest] of packages) {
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
    for (const [key, specifier] of Object.entries(manifest.dependencies ?? {})) {
      if (specifier.startsWith('workspace:')) manifest.dependencies[key] = packages.get(key).version
    }
    writeFileSync(join(to, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
}

if (import.meta.main) {
  const [directory, extra] = process.argv.slice(2)
  if (!directory || extra !== undefined || process.platform !== 'linux') {
    throw new Error('Usage (Linux): node scripts/portable/stage-workspace.mjs <extension stage>')
  }
  const destination = resolve(directory)
  const entrypoints = [products.extension]
  const modules = join(destination, 'node_modules')
  mkdirSync(destination)
  mkdirSync(modules)
  stageWorkspacePackages(
    collectWorkspacePackages(entrypoints),
    entrypoints,
    modules,
    candidate().version,
  )
}
