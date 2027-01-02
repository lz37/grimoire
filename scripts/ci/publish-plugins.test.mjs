import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

const version = '0.0.0-nightly.1793202123.g0123456789ab'
const commit = '0123456789ab' + '0'.repeat(28)
const integrity = `sha512-${'a'.repeat(86)}==`

function catalog(source, options = {}) {
  return publishedPackages.map((id) => {
    const { name, file, registry } = pluginTarget(id, source)
    const entry = { name, file, registry, version, integrity }
    if (options.commit) entry.commit = options.commit
    if (source === 'npmjs' && options.published !== undefined) entry.published = options.published
    return entry
  })
}
const entries = catalog('npmjs')
const packages = catalog('github')
const spec = (entry) => `${entry.name}@${version}`
const exact = (entry) => ({
  name: entry.name,
  version,
  'dist.integrity': integrity,
  'dist-tags.nightly': version,
})

function incrementalManifest() {
  return {
    version,
    commit,
    packages: catalog('github', { commit }),
    npmjs: catalog('npmjs', { commit, published: true }),
  }
}

function selectionFor(overrides = {}) {
  return {
    commit,
    previous: null,
    archives: [],
    packages: [],
    npmjs: [],
    images: [],
    publishNpmjs: true,
    cache: [],
    reasons: {},
    retry: false,
    ...overrides,
  }
}

function publish(t, attempt, responses, target = 'npmjs', options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'publish-plugins-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const log = join(directory, 'npm-calls')
  writeFileSync(log, '')
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify(options.manifest ?? { version, npmjs: entries, packages }),
  )
  writeFileSync(
    join(directory, 'npm'),
    String.raw`#!${process.execPath}
const { appendFileSync } = require('node:fs')
const [command, target, ...args] = process.argv.slice(2)
const call = [command, target]
if (command === 'publish' || command === 'dist-tag') call.push(...args.slice(0, 2))
appendFileSync(${JSON.stringify(log)}, call.join(' ') + '\n')
const responses = ${JSON.stringify(responses)}
if (
  command === 'publish' &&
  (responses.failPublish ?? []).some((file) => target.endsWith(file))
) process.exitCode = 1
if (command === 'dist-tag' && args[0] === responses.failTag) process.exitCode = 1
if (command === 'view') {
  const response = responses[target]
  console.log(JSON.stringify(response ?? { error: { code: 'E404' } }))
  if (response === undefined) process.exitCode = 1
}
`,
    { mode: 0o700 },
  )
  const env = {
    PATH: `${directory}${delimiter}${process.env.PATH}`,
    GITHUB_RUN_ATTEMPT: attempt,
  }
  if (options.token !== null) env.NODE_AUTH_TOKEN = options.token ?? 'unused-by-test-cli'
  if (options.selection !== undefined) {
    const file = join(directory, 'selection.json')
    writeFileSync(file, JSON.stringify(options.selection))
    env.GRIMOIRE_SELECTION = file
  }
  const script = fileURLToPath(new URL('./publish-plugins.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, directory, target], {
    encoding: 'utf8',
    env,
  })
  return {
    ...result,
    calls: readFileSync(log, 'utf8').trimEnd().split('\n').filter(Boolean),
    directory,
    packages,
  }
}

const latest = entries.map((entry) => `dist-tag add ${spec(entry)} latest`)

void test('public npm promotes exact nightlies to latest without polling', (t) => {
  const result = publish(t, '1', {})
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.calls, [
    ...entries.map((entry) => `publish ${join(result.directory, entry.file)} --tag nightly`),
    ...latest,
  ])
})

void test('GitHub Packages publishes nightly without moving latest', (t) => {
  const result = publish(t, '1', {}, 'github')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    result.calls,
    result.packages.map((entry) => `publish ${join(result.directory, entry.file)} --tag nightly`),
  )
})

void test('a failed latest update is reported and a rerun can finish without republishing', (t) => {
  const result = publish(t, '1', { failTag: spec(entries[1]) })
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(`Failed to tag ${spec(entries[1])} as latest`))
  const published = Object.fromEntries(entries.map((entry) => [spec(entry), exact(entry)]))
  const retry = publish(t, '2', published)
  assert.equal(retry.status, 0, retry.stderr)
  assert.deepEqual(retry.calls, [...entries.map((entry) => `view ${spec(entry)}`), ...latest])
})

void test('a rerun skips exact published versions and publishes missing tarballs', (t) => {
  const [first, ...missing] = entries
  const result = publish(t, '2', { [spec(first)]: [exact(first)] })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.calls, [
    ...entries.map((entry) => `view ${spec(entry)}`),
    ...missing.map((entry) => `publish ${join(result.directory, entry.file)} --tag nightly`),
    ...latest,
  ])
})

for (const [field, value, failure] of [
  ['dist.integrity', undefined, /integrity .* missing/],
  ['dist-tags.nightly', '0.0.0-nightly.1793202124.g0123456789ac', /nightly tag does not point/],
]) {
  void test(`a rerun refuses conflicting ${field} before publishing any missing tarball`, (t) => {
    const [first, second] = entries
    const result = publish(t, '2', { [spec(second)]: { ...exact(second), [field]: value } })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, failure)
    assert.deepEqual(result.calls, [`view ${spec(first)}`, `view ${spec(second)}`])
  })
}

const publishCall = (id, target, directory) =>
  `publish ${join(directory, pluginTarget(id, target).file)} --tag nightly`
const viewCall = (id, target) => `view ${pluginTarget(id, target).name}@${version}`
const latestCall = (id) => `dist-tag add ${pluginTarget(id, 'npmjs').name}@${version} latest`

void test('incremental publishing selects only the requested registry packages and skips disabled or empty sets (C-T6)', (t) => {
  const manifest = incrementalManifest()
  const selection = selectionFor({
    packages: ['dsh-scribe'],
    npmjs: ['omp-legendlore', 'dsh-scribe'],
  })
  const npm = publish(t, '1', {}, 'npmjs', { manifest, selection })
  assert.equal(npm.status, 0, npm.stderr)
  assert.deepEqual(npm.calls, [
    publishCall('dsh-scribe', 'npmjs', npm.directory),
    publishCall('omp-legendlore', 'npmjs', npm.directory),
    latestCall('dsh-scribe'),
    latestCall('omp-legendlore'),
  ])
  const github = publish(t, '1', {}, 'github', { manifest, selection })
  assert.equal(github.status, 0, github.stderr)
  assert.deepEqual(github.calls, [publishCall('dsh-scribe', 'github', github.directory)])

  const disabled = publish(t, '1', {}, 'npmjs', {
    manifest,
    selection: selectionFor({ npmjs: ['dsh-scribe'], publishNpmjs: false }),
  })
  assert.equal(disabled.status, 0, disabled.stderr)
  assert.deepEqual(disabled.calls, [])

  const emptyNpm = publish(t, '1', {}, 'npmjs', {
    manifest,
    selection: selectionFor({ packages: ['dsh-grimoire'], npmjs: [] }),
  })
  assert.equal(emptyNpm.status, 0, emptyNpm.stderr)
  assert.deepEqual(emptyNpm.calls, [])

  const emptyGithub = publish(t, '1', {}, 'github', {
    manifest,
    selection: selectionFor({ packages: [], npmjs: ['dsh-grimoire'] }),
    token: null,
  })
  assert.equal(emptyGithub.status, 0, emptyGithub.stderr)
  assert.deepEqual(emptyGithub.calls, [])

  const missingToken = publish(t, '1', {}, 'github', {
    manifest,
    selection: selectionFor({ packages: ['dsh-grimoire'] }),
    token: null,
  })
  assert.equal(missingToken.status, 1)
  assert.match(missingToken.stderr, /NODE_AUTH_TOKEN/u)
  assert.deepEqual(missingToken.calls, [])
})

void test('incremental reruns avoid unnecessary reads and recover or reject same-version conflicts', (t) => {
  const manifest = incrementalManifest()
  const selection = selectionFor({ npmjs: ['dsh-grimoire', 'dsh-scribe'] })
  const first = entries[0]
  const second = entries[1]

  const ordinary = publish(t, '1', {}, 'npmjs', { manifest, selection })
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.deepEqual(ordinary.calls, [
    publishCall('dsh-grimoire', 'npmjs', ordinary.directory),
    publishCall('dsh-scribe', 'npmjs', ordinary.directory),
    latestCall('dsh-grimoire'),
    latestCall('dsh-scribe'),
  ])

  const recoveredRetry = publish(
    t,
    '1',
    { failPublish: ['dsh-grimoire.npmjs.tgz'], [spec(first)]: exact(first) },
    'npmjs',
    { manifest, selection },
  )
  assert.equal(recoveredRetry.status, 0, recoveredRetry.stderr)
  assert.deepEqual(recoveredRetry.calls, [
    publishCall('dsh-grimoire', 'npmjs', recoveredRetry.directory),
    viewCall('dsh-grimoire', 'npmjs'),
    publishCall('dsh-scribe', 'npmjs', recoveredRetry.directory),
    latestCall('dsh-grimoire'),
    latestCall('dsh-scribe'),
  ])

  const conflict = publish(
    t,
    '1',
    {
      failPublish: ['dsh-grimoire.npmjs.tgz'],
      [spec(first)]: { ...exact(first), 'dist.integrity': integrity.replace('aaaa', 'bbbb') },
    },
    'npmjs',
    { manifest, selection },
  )
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /integrity/u)
  assert.deepEqual(conflict.calls, [
    publishCall('dsh-grimoire', 'npmjs', conflict.directory),
    viewCall('dsh-grimoire', 'npmjs'),
  ])

  const retried = publish(t, '1', { [spec(first)]: exact(first) }, 'npmjs', {
    manifest,
    selection: selectionFor({ npmjs: ['dsh-grimoire', 'dsh-scribe'], retry: true }),
  })
  assert.equal(retried.status, 0, retried.stderr)
  assert.deepEqual(retried.calls, [
    viewCall('dsh-grimoire', 'npmjs'),
    viewCall('dsh-scribe', 'npmjs'),
    publishCall('dsh-scribe', 'npmjs', retried.directory),
    latestCall('dsh-grimoire'),
    latestCall('dsh-scribe'),
  ])

  const retryConflict = publish(
    t,
    '1',
    {
      [spec(first)]: exact(first),
      [spec(second)]: { ...exact(second), 'dist.integrity': integrity.replace('aaaa', 'cccc') },
    },
    'npmjs',
    { manifest, selection: selectionFor({ npmjs: ['dsh-grimoire', 'dsh-scribe'], retry: true }) },
  )
  assert.equal(retryConflict.status, 1)
  assert.match(retryConflict.stderr, /integrity/u)
  assert.deepEqual(retryConflict.calls, [
    viewCall('dsh-grimoire', 'npmjs'),
    viewCall('dsh-scribe', 'npmjs'),
  ])
})

void test('incremental publishing rejects stale or inconsistent selected manifest entries before npm calls', (t) => {
  for (const [label, manifest, selection, target, failure] of [
    [
      'stale selection commit',
      incrementalManifest(),
      selectionFor({ commit: 'f'.repeat(40), npmjs: ['dsh-grimoire'] }),
      'npmjs',
      /Selection commit/u,
    ],
    [
      'unpublished selected npmjs entry',
      (() => {
        const value = incrementalManifest()
        value.npmjs[0].published = false
        return value
      })(),
      selectionFor({ npmjs: ['dsh-grimoire'] }),
      'npmjs',
      /not marked published/u,
    ],
    [
      'selected package commit mismatch',
      (() => {
        const value = incrementalManifest()
        value.packages[0].commit = 'f'.repeat(40)
        return value
      })(),
      selectionFor({ packages: ['dsh-grimoire'] }),
      'github',
      /snapshot commit/u,
    ],
    [
      'selected package version mismatch',
      (() => {
        const value = incrementalManifest()
        value.packages[0].version = '0.0.0-nightly.1.g000000000000'
        return value
      })(),
      selectionFor({ packages: ['dsh-grimoire'] }),
      'github',
      /snapshot version/u,
    ],
    [
      'unknown selected product',
      incrementalManifest(),
      selectionFor({ packages: ['missing-package'] }),
      'github',
      /Unknown selected/u,
    ],
    [
      'duplicate selected product',
      incrementalManifest(),
      selectionFor({ packages: ['dsh-grimoire', 'dsh-grimoire'] }),
      'github',
      /Duplicate selected/u,
    ],
  ]) {
    const result = publish(t, '1', {}, target, { manifest, selection })
    assert.equal(result.status, 1, label)
    assert.match(result.stderr, failure, label)
    assert.deepEqual(result.calls, [], label)
  }
})
