/**
 * Native and WASM libraries, compared on one corpus.
 *
 * `crates/familiar-schema-ts/tests/fixtures/parity.json` is the frozen input and
 * `parity.native.json` is the native crate's golden answer. The Rust corpus test
 * asserts that golden directly; this test replays the same cases through the
 * built WASM module and compares strings without starting a subprocess. Neither
 * side restates a rendering rule.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// The generated glue is a build artifact (`lib/wasm` is produced by `pnpm build`);
// importing it initializes nothing, so the test can name it statically.
import * as generated from '../lib/wasm/familiar_schema_ts.js'

/** Both runners use the renderer's corpus and native observations. */
const fixtures = fileURLToPath(
  new URL('../../../crates/familiar-schema-ts/tests/fixtures/', import.meta.url),
)
const corpusPath = join(fixtures, 'parity.json')
const nativePath = join(fixtures, 'parity.native.json')

function readCases(path: string): readonly unknown[] {
  const fixture: unknown = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(
    typeof fixture === 'object' &&
      fixture !== null &&
      'cases' in fixture &&
      Array.isArray(fixture.cases),
  )
  return fixture.cases
}

void test('native and WASM libraries answer the shared corpus byte for byte', async () => {
  const corpus = readCases(corpusPath)
  assert.ok(corpus.length > 0, 'the corpus has cases')

  const native = readCases(nativePath)
  await generated.default({
    module_or_path: readFileSync(
      new URL('../lib/wasm/familiar_schema_ts_bg.wasm', import.meta.url),
    ),
  })
  assert.equal(generated.envelope_version(), 1)
  assert.equal(native.length, corpus.length, 'case count')

  for (const [index, declared] of corpus.entries()) {
    const expected = native[index]
    assert.ok(
      typeof declared === 'object' &&
        declared !== null &&
        'name' in declared &&
        typeof declared.name === 'string' &&
        'request' in declared,
      `invalid corpus case ${index}`,
    )
    assert.ok(
      typeof expected === 'object' &&
        expected !== null &&
        'name' in expected &&
        'response' in expected,
      `invalid native observation ${index}`,
    )
    assert.equal(expected.name, declared.name, `case ${index} name`)
    const request = JSON.stringify(declared.request)
    assert.equal(
      generated.render_json(request),
      expected.response,
      `${declared.name}: native and WASM disagree`,
    )
  }
})
