/**
 * The native side and the WASM side of the same Rust core, compared.
 *
 * `conformance/result-cases.json` is frozen input: byte chunks, limits, selectors and
 * a call order. Each side runs it through the real core and answers observations.
 * The native runner writes its observations to a file; the WASM runner uses the
 * generated module. This test compares their answers operation by operation.
 *
 * Neither side restates a result rule: the JSONL bytes are the core's own files, the
 * pages and facts are the core's reader, and the framing is the same code on both
 * sides. A difference is therefore a difference in the shared core, not in the
 * harness.
 */

import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { runCorpus } from './corpus.js'

import type { Corpus } from './corpus.js'

/** What the native runner wrote. */
interface NativeObservations {
  readonly cases: readonly { readonly name: string; readonly observations: readonly unknown[] }[]
}

/** The repository root, from this file's own location. */
const root = fileURLToPath(new URL('../../../../../', import.meta.url))

/** The shared corpus, the one input both sides read. */
const corpusPath = join(root, 'conformance', 'result-cases.json')

const cargoArgs = [
  'test',
  '--locked',
  '-p',
  'result-core',
  '--lib',
  'wasm::tests::result_conformance',
]
const exec = promisify(execFile)
const cargoTimeoutMs = 120_000

/**
 * Run the native half and read its observations.
 *
 * The native runner is an ordinary `cargo test` target; it writes its observations
 * only when `RESULT_CONFORMANCE_OUT` names a file, which is why the same command is
 * cheap and side-effect free in a plain `cargo test` run.
 */
async function nativeObservations(): Promise<NativeObservations> {
  const directory = mkdtempSync(join(tmpdir(), 'result-core-corpus-'))
  const out = join(directory, 'native.json')
  try {
    await exec('cargo', cargoArgs, {
      cwd: root,
      env: {
        ...process.env,
        RESULT_CONFORMANCE_IN: corpusPath,
        RESULT_CONFORMANCE_OUT: out,
      },
      timeout: cargoTimeoutMs,
    }).catch((error: unknown) => {
      const stdout =
        typeof error === 'object' && error !== null && 'stdout' in error ? error.stdout : undefined
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error ? error.stderr : undefined
      throw new Error(
        `cargo ${cargoArgs.join(' ')} failed:\n${String(stdout)}\n${String(stderr)}`,
        {
          cause: error,
        },
      )
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the native runner writes the declared observation shape
    return JSON.parse(readFileSync(out, 'utf8')) as NativeObservations
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it(
  'the native core and the WASM core answer the shared corpus identically',
  { timeout: cargoTimeoutMs + 5_000 },
  async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- conformance/result-cases.json is the frozen shared corpus
    const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as Corpus
    expect(corpus.cases.length, 'the corpus has cases').toBeGreaterThan(0)
    const native = await nativeObservations()
    const wasm = runCorpus(corpus)
    expect(wasm.cases.length, 'case count').toBe(native.cases.length)
    for (const [index, expected] of native.cases.entries()) {
      const actual = wasm.cases[index]
      expect(actual.name, `case ${index} is ${expected.name}`).toBe(expected.name)
      expect(actual.observations.length, `${expected.name}: observation count`).toBe(
        expected.observations.length,
      )
      for (const [position, observation] of expected.observations.entries()) {
        expect(
          actual.observations[position],
          `${expected.name}: observation ${position}`,
        ).toStrictEqual(observation)
      }
    }
  },
)
