import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { pluginTarget } from '../portable/plugin-package.mjs'

import products from './products.json' with { type: 'json' }

const version = '0.0.0-nightly.1793202123.g0123456789ab'
const integrity = `sha512-${'a'.repeat(86)}==`
const entries = products.plugins.map((id) => ({ ...pluginTarget(id, 'npmjs'), version, integrity }))
const spec = (entry) => `${entry.name}@${version}`
const exact = (entry) => ({
  name: entry.name,
  version,
  'dist.integrity': integrity,
  'dist-tags.nightly': version,
})

function publish(t, attempt, responses) {
  const directory = mkdtempSync(join(tmpdir(), 'publish-plugins-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const log = join(directory, 'npm-calls')
  writeFileSync(log, '')
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version, npmjs: entries }))
  writeFileSync(
    join(directory, 'npm'),
    String.raw`#!${process.execPath}
    const { appendFileSync } = require('node:fs')
const [command, target] = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, command + ' ' + target + '\n')
if (command === 'view') {
  const response = ${JSON.stringify(responses)}[target]
  console.log(JSON.stringify(response ?? { error: { code: 'E404' } }))
  if (response === undefined) process.exitCode = 1
}
`,
    { mode: 0o700 },
  )
  const script = fileURLToPath(new URL('./publish-plugins.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, directory, 'npmjs'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${directory}${delimiter}${process.env.PATH}`,
      GITHUB_RUN_ATTEMPT: attempt,
    },
  })
  return {
    ...result,
    calls: readFileSync(log, 'utf8').trimEnd().split('\n').filter(Boolean),
    directory,
  }
}

test('a first attempt publishes each tarball without inspecting the registry', (t) => {
  const result = publish(t, '1', {})
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    result.calls,
    entries.map((entry) => `publish ${join(result.directory, entry.file)}`),
  )
})

test('a rerun skips exact published versions and publishes missing tarballs', (t) => {
  const [first, second] = entries
  const result = publish(t, '2', { [spec(first)]: [exact(first)] })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.calls, [
    `view ${spec(first)}`,
    `view ${spec(second)}`,
    `publish ${join(result.directory, second.file)}`,
  ])
})

for (const [field, value, failure] of [
  ['dist.integrity', undefined, /integrity .* missing/],
  ['dist-tags.nightly', '0.0.0-nightly.1793202124.g0123456789ac', /nightly tag does not point/],
]) {
  test(`a rerun refuses conflicting ${field} before publishing any missing tarball`, (t) => {
    const [first, second] = entries
    const result = publish(t, '2', { [spec(second)]: { ...exact(second), [field]: value } })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, failure)
    assert.deepEqual(result.calls, [`view ${spec(first)}`, `view ${spec(second)}`])
  })
}
