import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

const version = '0.0.0-nightly.1793202123.g0123456789ab'
const integrity = `sha512-${'a'.repeat(86)}==`
function catalog(source) {
  return publishedPackages.map((id) => {
    const { name, file, registry } = pluginTarget(id, source)
    return { name, file, registry, version, integrity }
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

function publish(t, attempt, responses, target = 'npmjs') {
  const directory = mkdtempSync(join(tmpdir(), 'publish-plugins-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const log = join(directory, 'npm-calls')
  writeFileSync(log, '')
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify({ version, npmjs: entries, packages }),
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
if (command === 'dist-tag' && args[0] === responses.failTag) process.exitCode = 1
if (command === 'view') {
  const response = responses[target]
  console.log(JSON.stringify(response ?? { error: { code: 'E404' } }))
  if (response === undefined) process.exitCode = 1
}
`,
    { mode: 0o700 },
  )
  const script = fileURLToPath(new URL('./publish-plugins.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, directory, target], {
    encoding: 'utf8',
    env: {
      PATH: `${directory}${delimiter}${process.env.PATH}`,
      NODE_AUTH_TOKEN: 'unused-by-test-cli',
      GITHUB_RUN_ATTEMPT: attempt,
    },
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
