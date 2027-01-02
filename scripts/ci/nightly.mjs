import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { portableInputs } from '../portable/inputs.mjs'

import { checkout, writeJson } from './candidate.mjs'
import { impacted } from './impact.mjs'
import products from './products.json' with { type: 'json' }
import { baseline } from './release.mjs'
import { selectProducts } from './selection.mjs'

export function jobsFor(plan) {
  const { linux, windows, targets } = portableInputs(plan)
  const pack = targets.size > 0
  const ghcr = plan.images.length > 0
  const cache = plan.cache.length > 0
  return {
    linux: Boolean(pack || linux.controller || linux.node),
    lightweight: !linux.kernel && !linux.node,
    windows: Boolean(windows.controller || windows.node || windows.kernelInput),
    images: ghcr || cache,
    cache,
    ghcr,
    pack,
    github: plan.packages.length > 0,
    npmjs: plan.publishNpmjs && plan.npmjs.length > 0,
    publish: pack || ghcr || plan.archives.length > 0,
  }
}

// Windows always runs the native test gate, even when it has no ZIP to upload.
export function artifactIds(plan, needs) {
  const jobs = jobsFor(plan)
  const ids = []
  for (const name of ['test', 'linux', 'windows', 'images']) {
    const runs = name === 'test' || name === 'windows' || jobs[name]
    if (needs[name]?.result !== (runs ? 'success' : 'skipped')) {
      throw new Error(`Unexpected Nightly result for ${name}`)
    }
    if (name === 'images' ? jobs.ghcr : jobs[name]) {
      const id = needs[name].outputs?.artifact
      if (!/^\d+$/u.test(id ?? '')) throw new Error(`Missing ${name} artifact ID`)
      ids.push(id)
    }
  }
  if (ids.length === 0) throw new Error('Refusing empty Nightly download')
  return ids.join(',')
}

// Two trees suffice, including on a force push. Treat renames as deletion +
// addition so that both consumers are considered, even for cross-package moves.
export function changesSince(root, from, to) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const paths = git('diff', '--no-renames', '--name-only', '-z', from, to, '--')
    .split('\0')
    .filter(Boolean)
  if (!paths.some((path) => /^packages\/[^/]+\/package\.json$/u.test(path))) {
    return impacted(paths, { root })
  }
  const previousRoot = mkdtempSync(join(tmpdir(), 'nightly-deps-'))
  try {
    const files = git('ls-tree', '-r', '--name-only', '-z', from, 'packages')
    for (const path of files.split('\0')) {
      if (!/^packages\/[^/]+\/package\.json$/u.test(path)) continue
      const target = join(previousRoot, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, git('show', `${from}:${path}`))
    }
    return impacted(paths, { root, previousRoot })
  } finally {
    rmSync(previousRoot, { recursive: true, force: true })
  }
}

// A deleted Git object is a reason to rebuild. Authorization, network and
// transport failures are not evidence that the old tree was deleted.
export function fetchBase(base, git = execFileSync) {
  try {
    git(
      'git',
      [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!gh auth git-credential',
        'fetch',
        '--no-tags',
        '--depth=1',
        'origin',
        base,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] },
    )
    return true
  } catch (error) {
    if (error.stderr?.includes(`not our ref ${base}`)) return false
    throw error
  }
}

async function planNightly() {
  const { commit } = checkout()
  const origin = process.env.GITHUB_REPOSITORY === products.repository
  const state = origin ? await baseline() : { previous: null }
  const base = state.previous?.commit
  const changes =
    base && (base === commit || fetchBase(base))
      ? changesSince(process.cwd(), base, commit)
      : undefined
  const selection = selectProducts(commit, state, changes, process.env.NPMJS_NIGHTLY === 'true')
  const jobs = jobsFor(selection)
  const { previous, ...summary } = selection
  console.log(JSON.stringify({ baseline: previous?.commit, ...summary, jobs }, null, 2))
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `plan=${JSON.stringify(selection)}\njobs=${JSON.stringify(jobs)}\n`,
  )
}

function prepare() {
  const selection = JSON.parse(process.env.NIGHTLY_PLAN)
  if (selection.commit !== process.env.GITHUB_SHA) throw new Error('Wrong workflow selection')
  const file = join(process.env.RUNNER_TEMP, 'selection.json')
  if (process.env.NIGHTLY_NEEDS) {
    const needs = JSON.parse(process.env.NIGHTLY_NEEDS)
    const ids = artifactIds(selection, needs)
    if (selection.images.length) selection.imageReceipt = JSON.parse(needs.images.outputs.receipt)
    appendFileSync(process.env.GITHUB_OUTPUT, `ids=${ids}\n`)
  }
  writeJson(file, selection)
  appendFileSync(process.env.GITHUB_ENV, `GRIMOIRE_SELECTION=${file}\n`)
}

if (import.meta.main) {
  switch (process.argv[2]) {
    case 'plan':
      await planNightly()
      break
    case 'prepare':
      prepare()
      break
    default:
      throw new Error('Usage: nightly.mjs plan|prepare')
  }
}
