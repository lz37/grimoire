/**
 * Native and WASM libraries, compared on one corpus.
 *
 * `familiar/crates/schema-ts/tests/fixtures/parity.json` is the frozen input and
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
import * as generated from '../lib/wasm/schema_ts_wasm.js'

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

/** The generated module, used here as the raw binding the loader wraps. */
interface WasmBindings {
  readonly default: (input: { readonly module_or_path: Uint8Array }) => Promise<unknown>
  readonly render_json: (input: string) => string
  readonly envelope_version: () => number
}

/** The repository root, from this file's own location. */
const root = fileURLToPath(new URL('../../../', import.meta.url))

/** The shared corpus both languages read. */
const corpusPath = join(root, 'familiar', 'crates', 'schema-ts', 'tests', 'fixtures', 'parity.json')

const nativePath = join(
  root,
  'familiar',
  'crates',
  'schema-ts',
  'tests',
  'fixtures',
  'parity.native.json',
)

function nativeObservations(): Observations {
  return JSON.parse(readFileSync(nativePath, 'utf8')) as Observations
}

async function wasmBindings(): Promise<WasmBindings> {
  const bindings = generated as unknown as WasmBindings
  await bindings.default({
    module_or_path: new Uint8Array(
      readFileSync(new URL('../lib/wasm/schema_ts_wasm_bg.wasm', import.meta.url)),
    ),
  })
  return bindings
}

void test('native and WASM libraries answer the shared corpus byte for byte', async () => {
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as Corpus
  assert.ok(corpus.cases.length > 0, 'the corpus has cases')

  const native = nativeObservations()
  const bindings = await wasmBindings()
  assert.equal(bindings.envelope_version(), 1)
  assert.equal(native.cases.length, corpus.cases.length, 'case count')

  for (const [index, declared] of corpus.cases.entries()) {
    const expected = native.cases[index]
    assert.equal(expected.name, declared.name, `case ${index} name`)
    const request = JSON.stringify(declared.request)
    assert.equal(
      bindings.render_json(request),
      expected.response,
      `${declared.name}: native and WASM disagree`,
    )
  }
})
