import { readFileSync } from 'node:fs'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

import products from './products.json' with { type: 'json' }

export function readSelection() {
  const file = process.env.GRIMOIRE_SELECTION
  if (!file) return undefined
  const plan = JSON.parse(readFileSync(file, 'utf8'))
  if (process.env.GITHUB_SHA && plan.commit !== process.env.GITHUB_SHA) {
    throw new Error('Nightly selection belongs to another commit')
  }
  return plan
}

const all = {
  archives: Object.entries(products.platforms).flatMap(([platform, extension]) =>
    products.archives.map((id) => `${id}-${platform}.${extension}`),
  ),
  packages: publishedPackages,
  npmjs: publishedPackages,
  images: Object.keys(products.images),
  cache: ['weaved', 'grimoire-controller'],
}

// An interrupted upload may already have replaced part of the snapshot. Repair
// those products even if a subsequent push reverted their original changes.
export function selectProducts(commit, baseline, changes, publishNpmjs) {
  const { previous, pending } = baseline
  const selected = {}
  const reasons = changes?.reasons ?? { all: previous ? 'History unavailable' : 'First release' }
  for (const [kind, allowed] of Object.entries(all)) {
    const requested = new Set(changes ? changes[kind === 'npmjs' ? 'packages' : kind] : allowed)
    for (const id of pending?.[kind] ?? []) requested.add(id)
    if (kind === 'npmjs' && publishNpmjs && previous) {
      for (const id of allowed) {
        const file = pluginTarget(id, 'npmjs').file
        if (!previous.npmjs.some((entry) => entry.file === file && entry.published)) {
          requested.add(id)
          reasons[`npmjs:${id}`] = 'No completed npmjs publication'
        }
      }
    }
    selected[kind] = allowed.filter((id) => requested.has(id))
    if (selected[kind].length !== requested.size) throw new Error(`Unknown ${kind} product`)
  }
  if (pending) reasons.retry = `Interrupted delivery of ${pending.commit}`
  return {
    commit,
    previous,
    tag: baseline.tag ?? previous?.commit,
    ...selected,
    publishNpmjs,
    retry: Boolean(pending),
    reasons,
  }
}
