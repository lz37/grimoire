import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { candidate } from '../ci/candidate.mjs'
import products from '../ci/products.json' with { type: 'json' }

import { collectWorkspacePackages, root, workspaceDependencies } from './workspace.mjs'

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
    for (const key of workspaceDependencies(manifest)) {
      manifest.dependencies[key] = packages.get(key).version
    }
    writeFileSync(join(to, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
}

if (import.meta.main) {
  const [directory, ...plugins] = process.argv.slice(2)
  if (
    !directory ||
    process.platform !== 'linux' ||
    plugins.some((id) => !products.plugins.includes(id))
  ) {
    throw new Error(
      'Usage (Linux): node scripts/portable/stage-workspace.mjs <stage> [dsh plugin IDs...]',
    )
  }
  const destination = resolve(directory)
  const entrypoints = plugins.length ? plugins : [products.extension]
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
