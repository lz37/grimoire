/**
 * The WASM half of the shared result conformance corpus.
 *
 * `conformance/result-cases.json` is one script of core calls. This runner executes
 * it through the generated WASM module over an in-memory host and answers the same
 * observation objects the native runner answers, so the two can be compared without
 * either side restating a rule the core owns: the JSONL bytes come from the core's
 * file, the pages and facts from the core's reader.
 */

import {
  ResultCoreError,
  openStore,
  storeEpoch,
  storeList,
  storePage,
  storeRelease,
  storeResolve,
  storeSweep,
  streamCreate,
  streamFinish,
  streamForeground,
  streamId,
  streamPage,
  streamState,
  streamTail,
  streamWrite,
} from '#dsh-grimoire/result/core'

import { createMemoryBridge, decodeHex, encodeText } from './memory-bridge.js'

import type { ResultEndReason, ResultFacts } from '#dsh-grimoire/result/core'

import type { MemoryNamespace } from './memory-bridge.js'

/** One declared corpus. */
export interface Corpus {
  /** The limits every case starts from. */
  readonly limits: Readonly<Record<string, number>>
  /** Milliseconds since the Unix epoch the host's clock starts at. */
  readonly clock: number
  readonly cases: readonly Case[]
}

/** One script of calls. */
export interface Case {
  readonly name: string
  readonly agent?: string
  /** A shallow patch over the corpus limits. */
  readonly limits?: Readonly<Record<string, number>>
  readonly stream: { readonly kind: 'foreground' | 'create'; readonly maxBytes: number }
  readonly ops: readonly Op[]
  readonly dumpFiles?: boolean
}

/** One corpus call. */
export interface Op {
  readonly op: string
  readonly channel?: 'stdout' | 'stderr' | 'body'
  readonly text?: string
  readonly hex?: string
  readonly times?: number
  readonly reason?: ResultEndReason
  readonly selector?: readonly string[]
  readonly follow?: boolean
  readonly id?: string
  readonly agent?: string
  readonly expectError?: boolean
  readonly ms?: number
}

/** Everything one case produced. */
export interface CaseObservations {
  readonly name: string
  readonly observations: readonly unknown[]
}

/** One failure, as the transport renders one. */
function failureOf(thrown: unknown): { code: string; message: string; data?: unknown } {
  if (thrown instanceof ResultCoreError) {
    return thrown.data === undefined
      ? { code: thrown.code, message: thrown.message }
      : { code: thrown.code, message: thrown.message, data: thrown.data }
  }
  throw thrown
}

/** The invariant the corpus itself declares. */
function checkExpected(name: string, observation: unknown, expectError: boolean): void {
  const failed =
    typeof observation === 'object' &&
    observation !== null &&
    'error' in observation &&
    observation.error !== undefined
  if (failed !== expectError) {
    throw new Error(
      `case ${name}: expected error = ${String(expectError)}: ${JSON.stringify(observation)}`,
    )
  }
}

/** One chunk of corpus bytes. */
function chunkOf(op: Op): Uint8Array {
  if ((op.text === undefined) === (op.hex === undefined)) {
    throw new Error(`a write needs exactly one of text or hex: ${JSON.stringify(op)}`)
  }
  return op.text === undefined ? decodeHex(op.hex ?? '') : encodeText(op.text)
}

/** Run one case and answer its observations. */
function runCase(corpus: Corpus, entry: Case): CaseObservations {
  const limits: Record<string, number> = { ...corpus.limits }
  if (entry.limits !== undefined) Object.assign(limits, entry.limits)
  const fixture = createMemoryBridge({ startMs: corpus.clock })
  const stores: number[] = []
  const open = () => {
    const store = openStore({ limits }, fixture.bridge)
    stores.push(store)
    return store
  }
  try {
    return observeCase(entry, fixture.namespace, open)
  } finally {
    for (const store of stores) storeRelease(store)
  }
}

function observeCase(
  entry: Case,
  namespace: MemoryNamespace,
  reopen: () => number,
): CaseObservations {
  let store = reopen()
  const observations: unknown[] = [{ op: 'open', ...storeEpoch(store) }]
  const open = (kind: string, maxBytes: number) => {
    if (kind === 'foreground') return streamForeground(store, entry.agent, maxBytes)
    if (kind === 'create') return streamCreate(store, entry.agent, maxBytes)
    throw new Error(`case ${entry.name}: unknown stream kind ${kind}`)
  }
  let stream = open(entry.stream.kind, entry.stream.maxBytes)
  let follow: readonly string[] | null = null

  for (const op of entry.ops) {
    switch (op.op) {
      case 'write': {
        const bytes = chunkOf(op)
        let verdict: 'continue' | 'ceiling' = 'continue'
        // A repeated write is one corpus op over many chunks: the observation is the
        // first crossing (a ceiling is reported once), or `continue` when every chunk
        // was absorbed.
        for (let index = 0; index < (op.times ?? 1); index += 1) {
          if (streamWrite(stream, op.channel ?? 'stdout', bytes).verdict === 'ceiling') {
            verdict = 'ceiling'
          }
        }
        observations.push({ op: 'write', verdict })
        break
      }
      case 'finish': {
        const facts: ResultFacts = streamFinish(stream, op.reason ?? 'source-end')
        observations.push({ op: 'finish', facts })
        break
      }
      case 'tail': {
        observations.push({ op: 'tail', tail: streamTail(stream) })
        break
      }
      case 'state': {
        observations.push({ op: 'state', state: streamState(stream) })
        break
      }
      case 'id': {
        observations.push({ op: 'id', id: streamId(stream) })
        break
      }
      case 'page': {
        const selector = op.follow === true && follow != null ? follow : (op.selector ?? [])
        let observation: unknown
        try {
          const page = streamPage(stream, selector)
          follow = page.nextSelector
          observation = { op: 'page', page }
        } catch (thrown) {
          follow = null
          observation = { op: 'page', error: failureOf(thrown) }
        }
        checkExpected(entry.name, observation, op.expectError === true)
        observations.push(observation)
        break
      }
      case 'storePage': {
        let observation: unknown
        try {
          const page = storePage(store, op.agent ?? entry.agent, op.id ?? '', op.selector ?? [])
          observation = { op: 'storePage', page }
        } catch (thrown) {
          observation = { op: 'storePage', error: failureOf(thrown) }
        }
        checkExpected(entry.name, observation, op.expectError === true)
        observations.push(observation)
        break
      }
      case 'list': {
        observations.push({
          op: 'list',
          results: storeList(store, op.agent ?? entry.agent).results,
        })
        break
      }
      case 'resolve': {
        let observation: unknown
        try {
          observation = {
            op: 'resolve',
            key: storeResolve(store, op.agent ?? entry.agent, op.id ?? '').key,
          }
        } catch (thrown) {
          observation = { op: 'resolve', error: failureOf(thrown) }
        }
        checkExpected(entry.name, observation, op.expectError === true)
        observations.push(observation)
        break
      }
      case 'sweep': {
        observations.push({ op: 'sweep', report: storeSweep(store) })
        break
      }
      case 'advance': {
        namespace.advance(op.ms ?? 0)
        observations.push({ op: 'advance', nowMs: namespace.now() })
        break
      }
      case 'reopen': {
        store = reopen()
        observations.push({ op: 'reopen', ...storeEpoch(store) })
        break
      }
      default: {
        throw new Error(`case ${entry.name}: unknown op ${op.op}`)
      }
    }
  }

  if (entry.dumpFiles !== false) {
    const files = namespace
      .keys()
      .toSorted()
      .map((key) => ({ key, text: namespace.text(key) }))
    observations.push({ op: 'files', files })
  }
  return { name: entry.name, observations }
}

/** Run every case of one corpus. */
export function runCorpus(corpus: Corpus): { cases: readonly CaseObservations[] } {
  return { cases: corpus.cases.map((entry) => runCase(corpus, entry)) }
}
