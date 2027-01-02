import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'
import { root } from '../portable/workspace.mjs'

import { artifactIds, changesSince, fetchBase, jobsFor } from './nightly.mjs'
import { selectProducts } from './selection.mjs'

const commit = 'c'.repeat(40)
const previous = {
  commit: 'a'.repeat(40),
  npmjs: publishedPackages.map((id) => ({ file: pluginTarget(id, 'npmjs').file, published: true })),
}
const nothing = () => ({ packages: [], images: [], archives: [], cache: [], reasons: {} })

// This repo is entirely synthetic, including when the CI test runs in a snapshot
// without .git. No inherited index, hooks, author information or remote.
function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'nightly-commits-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=ci@example.invalid', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    }).trim()
  git('init', '--quiet')
  for (const id of readdirSync(join(root, 'packages'))) {
    mkdirSync(join(cwd, 'packages', id), { recursive: true })
    copyFileSync(
      join(root, 'packages', id, 'package.json'),
      join(cwd, 'packages', id, 'package.json'),
    )
  }
  const snapshot = (...parents) => {
    git('update-index', '--add', '--remove', ...git('ls-files', '-coz').split('\0').filter(Boolean))
    return git(
      'commit-tree',
      git('write-tree'),
      '-m',
      'fixture',
      ...parents.flatMap((p) => ['-p', p]),
    )
  }
  return { cwd, snapshot }
}

void test('compare the completed tree across a cancelled run, a merge, a move and a dependency removal', (t) => {
  const { cwd, snapshot } = history(t)
  const extension = join(cwd, 'packages/omp-legendlore/src')
  mkdirSync(extension)
  const old = join(extension, 'source file.ts')
  const source = join(cwd, 'packages/legendlore/src')
  mkdirSync(source)
  writeFileSync(old, 'export const s = 1')
  const base = snapshot()
  writeFileSync(join(source, 'store.ts'), 'export const changed = true')
  const failed = snapshot(base)
  writeFileSync(join(cwd, 'docs.md'), 'documentation')
  const current = snapshot(failed, base)
  assert.deepEqual(changesSince(cwd, failed, current).packages, [])
  const selected = changesSince(cwd, base, current)
  assert.deepEqual(new Set(selected.packages), new Set(['omp-legendlore', 'dsh-grimoire']))
  assert.ok(!selected.archives.some((file) => file.startsWith('weaved-')))
  assert.equal(selected.images.includes('grimoire-kernel'), false)
  const scribe = join(cwd, 'packages/dsh-scribe/src')
  mkdirSync(scribe)
  copyFileSync(old, join(scribe, 'moved.ts'))
  rmSync(old)
  const moved = snapshot(current)
  assert.deepEqual(
    new Set(changesSince(cwd, current, moved).packages),
    new Set(['omp-legendlore', 'dsh-scribe']),
  )
  writeFileSync(join(cwd, 'packages/arcanist/package.json'), '{"name":"arcanist"}')
  const detached = snapshot(moved)
  assert.ok(changesSince(cwd, moved, detached).packages.includes('dsh-grimoire'))
})

const fail = (stderr) => () => {
  throw Object.assign(new Error('fetch failed'), { stderr })
}

void test('only a missing historical tree widens the plan; a failed read blocks it', () => {
  assert.throws(() => fetchBase(previous.commit, fail('connection refused')), /fetch failed/u)
  assert.equal(fetchBase(previous.commit, fail(`not our ref ${previous.commit}`)), false)
  const rebuild = selectProducts(commit, { previous }, undefined, true)
  assert.deepEqual(rebuild.packages, publishedPackages)
  assert.match(rebuild.reasons.all, /history unavailable/iu)
})
void test('first release, no-op, disabled npmjs and channel-only catchup select separate jobs', () => {
  const first = selectProducts(commit, { previous: null }, undefined, false)
  assert.deepEqual(first.packages, publishedPackages)
  assert.equal(jobsFor(first).npmjs, false)
  assert.equal(jobsFor(first).ghcr, true)
  assert.equal(jobsFor(first).windows, true)
  const none = selectProducts(commit, { previous }, nothing(), true)
  assert.equal(jobsFor(none).publish, false)
  assert.equal(jobsFor(none).linux, false)
  assert.throws(
    () =>
      artifactIds(none, {
        test: { result: 'success' },
        windows: { result: 'success' },
        linux: { result: 'skipped' },
        images: { result: 'skipped' },
      }),
    /empty Nightly/u,
  )
  const variant = selectProducts(
    commit,
    { previous },
    { ...nothing(), images: ['grimoire-docker'] },
    true,
  )
  assert.equal(jobsFor(variant).cache, false)
  assert.equal(
    artifactIds(variant, {
      test: { result: 'success' },
      windows: { result: 'success' },
      linux: { result: 'skipped' },
      images: { result: 'success', outputs: { artifact: '123' } },
    }),
    '123',
  )
  const disabled = structuredClone(previous)
  disabled.npmjs.find((p) => p.file === 'omp-legendlore.npmjs.tgz').published = false
  const catchup = selectProducts(commit, { previous: disabled }, nothing(), true)
  assert.deepEqual(catchup.npmjs, ['omp-legendlore'])
  assert.deepEqual(catchup.packages, [])
  const jobs = jobsFor(catchup)
  assert.ok(jobs.publish && jobs.npmjs && jobs.lightweight && jobs.linux)
  assert.ok(!jobs.github && !jobs.windows && !jobs.images)
  const interrupted = selectProducts(commit, { previous, pending: first }, nothing(), false)
  assert.deepEqual(interrupted.images, first.images)
  assert.deepEqual(interrupted.packages, first.packages)
})

void test('download only required IDs; reject failure, cancellation, accidental skip and missing inputs', () => {
  const plan = selectProducts(
    commit,
    { previous },
    { ...nothing(), packages: ['omp-legendlore'] },
    true,
  )
  const needs = {
    test: { result: 'success' },
    windows: { result: 'success', outputs: { artifact: '' } },
    linux: { result: 'success', outputs: { artifact: '7' } },
    images: { result: 'skipped' },
  }
  assert.equal(artifactIds(plan, needs), '7')
  for (const result of ['cancelled', 'failure', 'skipped']) {
    for (const job of ['linux', 'windows', 'test']) {
      assert.throws(() => artifactIds(plan, { ...needs, [job]: { result } }), new RegExp(job, 'u'))
    }
  }
  assert.throws(() => artifactIds(plan, { ...needs, linux: { result: 'success' } }), /artifact ID/u)
  const native = selectProducts(
    commit,
    { previous },
    { ...nothing(), packages: ['dsh-grimoire'] },
    true,
  )
  assert.throws(() => artifactIds(native, needs), /windows artifact/u)
  needs.windows.outputs.artifact = '9'
  assert.equal(artifactIds(native, needs), '7,9')
  const node = selectProducts(
    commit,
    { previous },
    { ...nothing(), archives: ['weaved-linux-x64.tar.gz'], cache: ['weaved'] },
    true,
  )
  assert.equal(artifactIds(node, { ...needs, images: { result: 'success' } }), '7')
})
