import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import products from '../ci/products.json' with { type: 'json' }

export const root = resolve(import.meta.dirname, '../..')
export const { plugins } = products

export function* workspaceDependencies(manifest) {
  for (const [key, version] of Object.entries(manifest.dependencies ?? {})) {
    if (version.startsWith('workspace:')) yield key
  }
}

export function collectWorkspacePackages(entrypoints) {
  const packages = new Map()
  function collect(name) {
    if (packages.has(name)) return
    const file = join(root, 'packages', name, 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    packages.set(name, manifest)
    for (const key of workspaceDependencies(manifest)) collect(key)
  }
  for (const name of entrypoints) collect(name)
  return packages
}

export const runtimePackages = collectWorkspacePackages(plugins)
