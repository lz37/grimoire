/**
 * The native side and the WASM side of the same Rust core, compared.
 *
 * `conformance/result-cases.json` is frozen input: byte chunks, limits, selectors and
 * a call order. Each side runs it through the real core and answers observations;
 * this test runs the native runner (`cargo test -p result-core-wasm --test
 * result_conformance`, which writes its observations to a file) and the WASM runner
 * through the generated module, then compares them operation by operation.
 *
 * Neither side restates a result rule: the JSONL bytes are the core's own files, the
 * pages and facts are the core's reader, and the framing is the same code on both
 * sides. A difference is therefore a difference in the shared core, not in the
 * harness.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { runCorpus } from './corpus.ts'

import type { Corpus } from './corpus.ts'

/** What the native runner wrote. */
interface NativeObservations {
  readonly cases: readonly { readonly name: string; readonly observations: readonly unknown[] }[]
}

/** The repository root, from this file's own location. */
const root = fileURLToPath(new URL('../../..', import.meta.url))

/** The shared corpus, the one input both sides read. */
const corpusPath = join(root, 'conformance', 'result-cases.json')

/**
 * Run the native half and read its observations.
 *
 * The native runner is an ordinary `cargo test` target; it writes its observations
 * only when `RESULT_CONFORMANCE_OUT` names a file, which is why the same command is
 * cheap and side-effect free in a plain `cargo test` run.
 */
function nativeObservations(): NativeObservations {
  const directory = mkdtempSync(join(tmpdir(), 'result-core-corpus-'))
  const out = join(directory, 'native.json')
  try {
    execFileSync(
      'cargo',
      ['test', '-p', 'result-core-wasm', '--test', 'result_conformance', '--', '--nocapture'],
      {
        cwd: root,
        env: {
          ...process.env,
          RESULT_CONFORMANCE_IN: corpusPath,
          RESULT_CONFORMANCE_OUT: out,
        },
        stdio: 'pipe',
      },
    )
  } catch (error) {
    const failure = error as { readonly stdout?: unknown; readonly stderr?: unknown }
    throw new Error(
      `cargo test -p result-core-wasm --test result_conformance failed:\n` +
        `${String(failure.stdout)}\n${String(failure.stderr)}`,
      { cause: error },
    )
  }
  return JSON.parse(readFileSync(out, 'utf8')) as NativeObservations
}

void test('the native core and the WASM core answer the shared corpus identically', () => {
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as Corpus
  assert.ok(corpus.cases.length > 0, 'the corpus has cases')
  const native = nativeObservations()
  const wasm = runCorpus(corpus)
  assert.equal(wasm.cases.length, native.cases.length, 'case count')
  for (const [index, expected] of native.cases.entries()) {
    const actual = wasm.cases[index]
    assert.equal(actual.name, expected.name, `case ${index} is ${expected.name}`)
    assert.equal(
      actual.observations.length,
      expected.observations.length,
      `${expected.name}: observation count`,
    )
    for (const [position, observation] of expected.observations.entries()) {
      assert.deepStrictEqual(
        actual.observations[position],
        observation,
        `${expected.name}: observation ${position}`,
      )
    }
  }
})
