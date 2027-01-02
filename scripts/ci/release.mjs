import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { pluginTarget } from '../portable/plugin-package.mjs'

import { validateBaseline } from './manifest.mjs'
import products from './products.json' with { type: 'json' }
import { readSelection } from './selection.mjs'

const repo = `repos/${products.repository}`
const tagRef = `${repo}/git/refs/tags/nightly`
const marker = '<!-- nightly-in-progress:'

async function get(path, optional = false, asset = false) {
  const response = await fetch(`${process.env.GITHUB_API_URL}/${repo}/${path}`, {
    headers: {
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      accept: asset ? 'application/octet-stream' : 'application/vnd.github+json',
    },
  })
  if (optional && response.status === 404) return null
  if (!response.ok) throw new Error(`Cannot read ${path}: HTTP ${response.status}`)
  return asset ? response.text() : response.json()
}

// --clobber deletes assets before uploading replacements. Keep the last complete
// catalog and the affected set in the release notes until every channel finishes.
export function pendingNotes(plan) {
  const { commit, previous, packages, npmjs, archives, images } = plan
  const checkpoint = {
    previous,
    tag: plan.tag,
    pending: { commit, packages, npmjs, archives, images },
  }
  const data = Buffer.from(JSON.stringify(checkpoint)).toString('base64')
  return `Updating Nightly to ${commit}. Wait for completion before downloading.\n\n${marker}${data} -->`
}

function releaseFiles(plan) {
  return [...plan.archives, ...plan.packages.map((id) => pluginTarget(id, 'github').file)]
}

function requireDownloads(release, previous, replacing, checksums) {
  for (const entry of [...previous.archives, ...previous.packages]) {
    if (replacing?.has(entry.file)) continue
    const asset = release.assets.find((item) => item.name === entry.file)
    if (
      asset?.state !== 'uploaded' ||
      (checksums && !checksums.has(`${entry.sha256}  ${entry.file}`)) ||
      (asset.digest && asset.digest !== `sha256:${entry.sha256}`)
    ) {
      throw new Error(`Missing or inconsistent Nightly asset: ${entry.file}`)
    }
  }
}

export async function baseline(request = get) {
  const [release, ref] = await Promise.all([
    request('releases/tags/nightly', true),
    request('git/ref/tags/nightly', true),
  ])
  if (!release && !ref) {
    // A private repository can also return 404 for an unauthorized request.
    await request('git/ref/heads/main')
    return { previous: null }
  }
  if (release?.tag_name !== 'nightly' || ref?.object?.type !== 'commit') {
    throw new Error('Incomplete Nightly release or tag')
  }
  if (release.body?.includes(marker)) {
    const data = release.body.split(marker)[1].split(' -->')[0]
    const checkpoint = JSON.parse(Buffer.from(data, 'base64').toString())
    if (checkpoint.previous !== null) validateBaseline(checkpoint.previous)
    if (
      !/^[0-9a-f]{40}$/u.test(checkpoint.pending?.commit) ||
      !['archives', 'packages', 'npmjs', 'images'].every((field) =>
        Array.isArray(checkpoint.pending[field]),
      )
    ) {
      throw new Error('Incomplete Nightly checkpoint')
    }
    if (![checkpoint.tag, checkpoint.pending.commit].includes(ref.object.sha)) {
      throw new Error('Nightly checkpoint and tag disagree')
    }
    if (checkpoint.previous) {
      requireDownloads(release, checkpoint.previous, new Set(releaseFiles(checkpoint.pending)))
    }
    return { ...checkpoint, tag: ref.object.sha }
  }
  const download = (file) => {
    const asset = release.assets.find((item) => item.name === file)
    if (!asset || asset.state !== 'uploaded') throw new Error(`Missing Nightly ${file}`)
    return request(`releases/assets/${asset.id}`, false, true)
  }
  const [text, sums] = await Promise.all([download('manifest.json'), download('SHA256SUMS')])
  const digest = createHash('sha256').update(text).digest('hex')
  const previous = JSON.parse(text)
  validateBaseline(previous)
  const checksums = new Set(sums.trimEnd().split('\n'))
  if (previous.commit !== ref.object.sha || !checksums.has(`${digest}  manifest.json`)) {
    throw new Error('Nightly tag or checksum differs from the manifest')
  }
  requireDownloads(release, previous, undefined, checksums)
  return { previous, tag: ref.object.sha }
}

function gh(args, cwd) {
  return execFileSync('gh', args, {
    cwd,
    env: { ...process.env, GH_REPO: products.repository },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim()
}

export function promote(step, plan, dir, run = gh) {
  const head = run(['api', `${repo}/git/ref/heads/main`, '--jq', '.object.sha'])
  if (head !== plan.commit) throw new Error('Nightly candidate is no longer main')
  if (step === 'begin') {
    if (plan.tag) run(['release', 'edit', 'nightly', '--notes', pendingNotes(plan)])
    return
  }
  if (step !== 'finish') throw new Error('Usage: release.mjs begin|finish <directory>')
  const files = releaseFiles(plan)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  const updated = new Set([
    ...files,
    ...plan.images.map((id) => `${id}.oci.tar`),
    ...plan.npmjs.map((id) => pluginTarget(id, 'npmjs').file),
  ])
  const lines = { updated: [], kept: [] }
  for (const entry of [
    ...manifest.archives,
    ...manifest.packages,
    ...manifest.images,
    ...manifest.npmjs,
  ]) {
    const list = updated.has(entry.file) ? lines.updated : lines.kept
    const status = entry.published === false ? ' (not published)' : ''
    list.push(`- ${entry.name ?? entry.file}: ${entry.version}${status}`)
  }
  const notes = `Nightly snapshot ${plan.commit}\n\nUpdated:\n${lines.updated.join('\n')}\n\nRetained:\n${lines.kept.join('\n') || 'none'}`
  files.push('manifest.json', 'SHA256SUMS')
  if (!plan.tag) {
    // First publication has no downloads to retain. If upload is interrupted,
    // the checkpoint demands another full candidate, not a second release.
    run(
      [
        'release',
        'create',
        'nightly',
        '--target',
        plan.commit,
        '--title',
        'Grimoire Nightly',
        '--prerelease',
        '--latest=false',
        '--notes',
        pendingNotes(plan),
      ],
      dir,
    )
  }
  run(['release', 'upload', 'nightly', '--clobber', ...files], dir)
  if (plan.tag && plan.tag !== plan.commit) {
    run(['api', '--method', 'PATCH', tagRef, '-f', `sha=${plan.commit}`, '-F', 'force=true'])
  }
  run(['release', 'edit', 'nightly', '--prerelease', '--latest=false', '--notes', notes])
}

// Re-running only failed jobs reuses the old selector output. In particular the
// first upload may already have created the release before the runner stopped.
export async function initialRetry(plan, request) {
  const current = await baseline(request)
  if (current.previous || (current.pending && current.pending.commit !== plan.commit)) {
    throw new Error('Nightly changed since selection; rerun the full workflow')
  }
  return { ...plan, tag: current.tag }
}

if (import.meta.main) {
  const plan = readSelection()
  const retry = !plan.tag && Number(process.env.GITHUB_RUN_ATTEMPT) > 1
  promote(process.argv[2], retry ? await initialRetry(plan) : plan, process.argv[3])
}
