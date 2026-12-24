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

/** What one corpus case asks for. */
interface CorpusCase {
  readonly name: string
  readonly request: unknown
}

/** One declared corpus. */
interface Corpus {
  readonly cases: readonly CorpusCase[]
}

/** What the native runner wrote. */
interface Observations {
  readonly cases: readonly { readonly name: string; readonly response: string }[]
}

/** Both runners use the renderer's corpus and native observations. */
const fixtures = fileURLToPath(
  new URL('../../../crates/familiar-schema-ts/tests/fixtures/', import.meta.url),
)
const corpusPath = join(fixtures, 'parity.json')
const nativePath = join(fixtures, 'parity.native.json')

function nativeObservations(): Observations {
  return JSON.parse(readFileSync(nativePath, 'utf8')) as Observations
}

void test('native and WASM libraries answer the shared corpus byte for byte', async () => {
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as Corpus
  assert.ok(corpus.cases.length > 0, 'the corpus has cases')

  const native = nativeObservations()
  await generated.default({
    module_or_path: readFileSync(
      new URL('../lib/wasm/familiar_schema_ts_bg.wasm', import.meta.url),
    ),
  })
  assert.equal(generated.envelope_version(), 1)
  assert.equal(native.cases.length, corpus.cases.length, 'case count')

  for (const [index, declared] of corpus.cases.entries()) {
    const expected = native.cases[index]
    assert.equal(expected.name, declared.name, `case ${index} name`)
    const request = JSON.stringify(declared.request)
    assert.equal(
      generated.render_json(request),
      expected.response,
      `${declared.name}: native and WASM disagree`,
    )
  }
})
