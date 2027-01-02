import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { writeJson } from './candidate.mjs'
import { publishImages } from './images.mjs'
import { fullManifest, legacyFullManifest } from './manifest-fixture.mjs'
import { baseline, initialRetry, pendingNotes, promote } from './release.mjs'
import { selectProducts } from './selection.mjs'

const head = 'e'.repeat(40)
const previous = fullManifest({ commit: 'a'.repeat(40), npmjsPublished: true })
const delta = { packages: ['omp-legendlore'], archives: [], images: [], cache: [], reasons: {} }
const plan = selectProducts(head, { previous }, delta, true)

function snapshot(manifest = previous) {
  const text = JSON.stringify(manifest)
  const assets = [
    'manifest.json',
    'SHA256SUMS',
    ...manifest.archives.map((e) => e.file),
    ...manifest.packages.map((e) => e.file),
  ]
  return {
    'releases/tags/nightly': {
      tag_name: 'nightly',
      assets: assets.map((name, id) => ({ name, id, state: 'uploaded' })),
    },
    'git/ref/tags/nightly': { object: { type: 'commit', sha: manifest.commit } },
    'releases/assets/0': text,
    'releases/assets/1': [
      ...manifest.archives,
      ...manifest.packages,
      { file: 'manifest.json', sha256: createHash('sha256').update(text).digest('hex') },
    ]
      .map((entry) => `${entry.sha256}  ${entry.file}\n`)
      .join(''),
  }
}

void test('only a confirmed initial release is unbased; network errors, mismatches and bad checksums stop selection', async () => {
  const fresh = await baseline((path) =>
    path === 'git/ref/heads/main' ? { object: { sha: head } } : null,
  )
  assert.equal(fresh.previous, null)
  const legacy = legacyFullManifest()
  const api = snapshot(legacy)
  const load = () => baseline((path) => api[path])
  assert.deepEqual((await load()).previous, legacy)
  await assert.rejects(
    baseline(() => {
      throw new Error('read failed')
    }),
    /read failed/u,
  )
  api['releases/assets/1'] = api['releases/assets/1'].split('\n').slice(1).join('\n')
  await assert.rejects(load(), /inconsistent Nightly asset/u)
  api['releases/assets/1'] = 'truncated'
  await assert.rejects(load(), /checksum/u)
  Object.assign(api, snapshot())
  api['git/ref/tags/nightly'].object.sha = head
  await assert.rejects(load(), /tag/u)
  delete api['git/ref/tags/nightly']
  await assert.rejects(load(), /Incomplete/u)
})

void test('an interrupted first upload resumes all products without recreating the release', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-first-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = fullManifest({ commit: head })
  writeJson(join(dir, 'manifest.json'), manifest)
  const api = snapshot(manifest)
  const release = api['releases/tags/nightly']
  release.assets = []
  const first = selectProducts(head, { previous: null }, undefined, true)
  assert.throws(
    () =>
      promote('finish', first, dir, (args) => {
        if (args[1] === 'create') release.body = args.at(-1)
        if (args[1] === 'upload') throw new Error('interrupted')
        return head
      }),
    /interrupted/u,
  )
  const recovered = await baseline((path) => api[path])
  assert.equal(recovered.previous, null)
  const retry = await initialRetry(first, (path) => api[path])
  assert.deepEqual(retry.images, selectProducts(head, recovered, undefined, true).images)
  await assert.rejects(
    initialRetry(first, (path) => snapshot()[path]),
    /changed since selection/u,
  )
  const writes = []
  promote('finish', retry, dir, (args) => {
    writes.push(args)
    return head
  })
  assert.deepEqual(
    writes.slice(1).map((args) => args[1]),
    ['upload', 'edit'],
  )
  assert.deepEqual(
    writes[1].slice(4).toSorted(),
    [...manifest.archives, ...manifest.packages]
      .map(({ file }) => file)
      .concat('manifest.json', 'SHA256SUMS')
      .toSorted(),
  )
})

void test('interrupted rolling asset replacement resumes from last success even when next push reverts the package', async () => {
  const api = snapshot()
  api['releases/tags/nightly'].body = pendingNotes(plan)
  const release = api['releases/tags/nightly']
  release.assets = release.assets.filter(
    ({ name }) => !['manifest.json', 'SHA256SUMS', 'omp-legendlore.tgz'].includes(name),
  )
  const recovered = await baseline((path) => api[path])
  assert.deepEqual(recovered.previous, previous)
  const retry = selectProducts('b'.repeat(40), recovered, { ...delta, packages: [] }, true)
  assert.deepEqual(retry.packages, ['omp-legendlore'])
  assert.equal(retry.retry, true)
  const retained = release.assets.pop()
  await assert.rejects(
    baseline((path) => api[path]),
    /inconsistent Nightly asset/u,
  )
  release.assets.push(retained)
  api['git/ref/tags/nightly'].object.sha = 'd'.repeat(40)
  await assert.rejects(
    baseline((path) => api[path]),
    /disagree/u,
  )
})

void test('two interrupted promotions can recover or roll back after a tag moved before the notes', async (t) => {
  const api = snapshot()
  const release = api['releases/tags/nightly']
  release.body = pendingNotes(plan)
  api['git/ref/tags/nightly'].object.sha = head
  const first = await baseline((path) => api[path])
  const secondPlan = selectProducts('b'.repeat(40), first, delta, true)
  release.body = pendingNotes(secondPlan)
  const second = await baseline((path) => api[path])
  const rollback = selectProducts(previous.commit, second, { ...delta, packages: [] }, true)
  const dir = mkdtempSync(join(tmpdir(), 'nightly-repair-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeJson(join(dir, 'manifest.json'), previous)
  const writes = []
  promote('finish', rollback, dir, (args) => {
    writes.push(args)
    return previous.commit
  })
  assert.ok(
    writes.some((args) => args.includes('PATCH') && args.includes(`sha=${previous.commit}`)),
  )
})

void test('release promotion moves the tag after selected files and never advances on failure or stale main', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeJson(join(dir, 'manifest.json'), { ...previous, commit: head })
  const calls = []
  const run = (args) => {
    calls.push(args)
    return head
  }
  assert.throws(() => promote('begin', plan, dir, () => previous.commit), /no longer main/u)
  promote('begin', plan, dir, run)
  assert.match(calls[1].at(-1), /nightly-in-progress/u)
  assert.throws(
    () =>
      promote('finish', plan, dir, (args) => {
        run(args)
        if (args[1] === 'upload') throw new Error('upload failed')
        return head
      }),
    /upload failed/u,
  )
  assert.ok(calls.every((args) => !args.includes('PATCH')))
  calls.length = 0
  promote('finish', plan, dir, run)
  assert.deepEqual(calls[1].slice(4), ['omp-legendlore.tgz', 'manifest.json', 'SHA256SUMS'])
  assert.ok(calls[2].includes('PATCH'))
  assert.match(calls[3].at(-1), /Updated:\n- .*omp-legendlore[\s\S]*Retained:\n- grimoire-/u)
})

void test('only selected GHCR references are touched; matching immutable tags are reused, conflicts rejected', () => {
  const manifest = fullManifest({ commit: head })
  const item = manifest.images.find((image) => image.file === 'grimoire-kernel.oci.tar')
  const images = { ...plan, images: ['grimoire-kernel'] }
  const calls = []
  publishImages(images, manifest, (args) => {
    calls.push(args)
    if (args[0] === 'inspect')
      throw Object.assign(new Error('missing'), { stderr: 'manifest unknown' })
  })
  assert.deepEqual(
    calls.slice(1).map((args) => args.at(-1)),
    [`docker://${item.name}:sha-${head.slice(0, 12)}`, `docker://${item.name}:nightly`],
  )
  assert.ok(calls[2].includes(`docker://${item.name}@${item.digest}`))
  calls.length = 0
  publishImages(images, manifest, (args) => {
    calls.push(args)
    return item.digest
  })
  assert.deepEqual(
    calls.map(([command]) => command),
    ['inspect', 'copy'],
  )
  assert.throws(() => publishImages(images, manifest, () => 'different'), /Conflicting/u)
  assert.throws(
    () => publishImages(images, previous, () => assert.fail('stale')),
    /Wrong candidate/u,
  )
})
