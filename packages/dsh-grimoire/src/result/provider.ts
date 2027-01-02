/**
 * The host's own stored execution results, over the shared Rust `result-core`.
 *
 * A host call (an MCP tool, or any later host-side execution) that produces more
 * than its inline budget has to be readable afterwards, exactly as a node's
 * `shell.run` result is. This provider is that store: it opens one namespace
 * directory, hands the core a synchronous storage adapter, and answers the two
 * questions the rest of the host asks — the wire's listing and page DTOs for
 * stored reads, and a body-only stream for a producer that is still
 * running.
 *
 * Nothing here decides what a result is. Ids, folding, the tail, `Y`/`Yp`/`D`,
 * paging with `next_selector`, the idle/absolute lifetime and the quota are the
 * core's, compiled once and called from the node and from here. What is left is the
 * host's own half: which directory the namespace is, which clock it injects, when
 * the sweep runs, and how a core failure becomes the typed error the adapter
 * already raises.
 *
 * The provider is deliberately synchronous. A caller that owns the bytes (an MCP
 * runtime appending to a stream, a plugin lifecycle sweeping) cannot await between a
 * write and its verdict, and the core's port is synchronous by contract; the only
 * promise in this module is the one `HostResultPort` requires.
 */
import { CoreError, readResultPage } from 'arcanist'

import { createResultFileBridge } from '#dsh-grimoire/result/bridge'
import { openResultIndex } from '#dsh-grimoire/result/catalog'
import {
  ResultCoreError,
  openStore,
  storeEpoch,
  storeList,
  storePage,
  storeRelease,
  storeSweep,
  streamCreate,
  streamFinish,
  streamForeground,
  streamId,
  streamRelease,
  streamState,
  streamTail,
  streamWrite,
} from '#dsh-grimoire/result/core'

import type { Logger } from '@deepseek-ai/cordis'
import type { FailureCode, HostResultPort, ResultReadInput, StoredHostResult } from 'arcanist'
import type { Facts, IncompleteReason, ResultInfo, ResultListResult, ResultReadResult } from 'sigil'

import type { ResultFileBridge } from '#dsh-grimoire/result/bridge'
import type { ResultIndexCatalog } from '#dsh-grimoire/result/catalog'
import type {
  ResultFacts,
  ResultLimitOverrides,
  ResultPage,
  ResultTail,
  SweepReport,
} from '#dsh-grimoire/result/core'

/**
 * Bytes one core write carries: the writer's own group size.
 *
 * `result-core` mirrors it from its readers (`GROUP_BYTES` in the writer), and the
 * WASM surface exports no constant for it, so the one number is restated here. It
 * bounds what a single write can fold and — because the stop threshold is decided
 * once per write — how far past `D` a producer's memory can run before it is told to
 * cancel.
 */
const GROUP_BYTES = 8192

/**
 * Inline budget for program output stored by the host.
 *
 * It matches the 46 kB preview ceiling the model-facing result renderers keep
 * under DeepSeek Harness's 50 kB spill threshold: a program body past it is
 * stored instead of returning as one large inline tool result.
 */
export const PROGRAM_INLINE_BYTES = 46_000

/** What one stored program body reports back to the trusted caller. */
export interface StoredProgramOutput {
  readonly id: string
  readonly bytes: number
  readonly lines: number
  readonly closed: true
  readonly createdMs?: number
  readonly source_complete: boolean
  readonly head_dropped: boolean
  readonly partial_first_line: boolean
  readonly incomplete_reason?: IncompleteReason
}

/** What one finished body-only stream reports. */
export interface ForegroundResult {
  /** The model-visible id, present only once the result has a file. */
  readonly id?: string
  /** What the core decided happened to this result. */
  readonly facts: Facts
  /** The rendered suffix of every channel. */
  readonly tail: ResultTail
}

/**
 * The body-only stream a host producer writes into.
 *
 * A producer hands over exactly the bytes it read; the core folds, numbers and
 * stores them. The stream is not a result yet: a producer that stays under
 * `maxBytes` never produces a file and never gets an id.
 */
export interface ForegroundResultStream {
  /** Append one chunk of body bytes; ignored once the stop threshold was crossed. */
  write(bytes: Uint8Array): void
  /** Close the result and report what the core decided; idempotent. */
  finish(reason?: 'source-end' | 'decode'): ForegroundResult
  /** Drop the stream handle; safe after `finish`, and never throws. */
  release(): void
}

export interface HostResultProviderOptions {
  /** The dedicated result directory; `0700` on POSIX, inherited ACL on creation on Windows. */
  readonly path: string
  /** Where a failure the caller cannot see is reported. */
  readonly log: Pick<Logger, 'warn'>
  /** Milliseconds since the Unix epoch; defaults to the wall clock. */
  readonly nowMs?: () => number
  /** Shallow overrides of the core's own limits. */
  readonly limits?: ResultLimitOverrides
}

/**
 * The host result plane this deployment mounts.
 *
 * `list` and `read` are the arcanist port, field for field; `foreground`, `sweep`
 * and `close` are the lifecycle the plugin owns. A deployment without this
 * provider refuses a `global` result read instead of reading a node's store, which
 * is why the port stays optional in `RuntimePorts`.
 */
export interface HostResultProvider extends HostResultPort {
  readonly index: ResultIndexCatalog
  /** Start one body-only result for one Agent. */
  foreground(agentId: string, maxBytes: number): ForegroundResultStream
  /**
   * Run one core sweep and reclaim expired host result metadata.
   *
   * `undefined` means the core sweep could not run; the failure is in the log.
   * The provider swallows failures on purpose — a plugin lifecycle timer calling
   * this must never take the host down.
   */
  sweep(): SweepReport | undefined
  /** Release every stream and file handle. Deletes nothing; idempotent. */
  close(): void
  /** How often the host should call {@link HostResultProvider.sweep}. */
  readonly sweepIntervalMs: number
}

/**
 * Project the core's facts onto the wire's.
 *
 * The two shapes are the same fields under the same `snake_case` names, so nothing
 * is renamed or recomputed. The one difference is the bridge's `parts`, typed as a
 * readonly array; the wire DTO spells it mutable, and copying the entries keeps both
 * vocabularies honest without inventing a field.
 */
function wireFacts(facts: ResultFacts): Facts {
  return {
    bytes_seen: facts.bytes_seen,
    bytes_kept: facts.bytes_kept,
    total_lines: facts.total_lines,
    head_dropped: facts.head_dropped,
    partial_first_line: facts.partial_first_line,
    source_complete: facts.source_complete,
    ...(facts.incomplete_reason === undefined
      ? {}
      : { incomplete_reason: facts.incomplete_reason }),
    ...(facts.exit_code === undefined ? {} : { exit_code: facts.exit_code }),
    ...(facts.signal === undefined ? {} : { signal: facts.signal }),
    ...(facts.created_s === undefined ? {} : { created_s: facts.created_s }),
    ...(facts.duration_ms === undefined ? {} : { duration_ms: facts.duration_ms }),
    ...(facts.parts === undefined ? {} : { parts: facts.parts.map((part) => ({ ...part })) }),
  }
}

/**
 * The host's typed failure for one core failure.
 *
 * The core raises the native protocol projection, so its code, message and payload
 * are already the wire's; raising them again as `CoreError` is what lets the adapter
 * route on `code` and hand `data` back unchanged. The cast keeps one string in
 * flight instead of a second table of code names that could drift.
 */
function asCoreError(thrown: unknown): CoreError {
  if (thrown instanceof ResultCoreError) {
    // oxlint-disable-next-line no-unsafe-type-assertion -- The bundled Rust core projects its errors to the native protocol's failure codes.
    return new CoreError(thrown.code as FailureCode, thrown.message, thrown.data)
  }
  if (thrown instanceof CoreError) return thrown
  return new CoreError('upstream_error', thrown instanceof Error ? thrown.message : String(thrown))
}

/** Run one core call, raising the host's typed failure instead of the bridge's. */
function core<T>(call: () => T): T {
  try {
    return call()
  } catch (thrown) {
    throw asCoreError(thrown)
  }
}

/**
 * One open store and the streams created from it.
 *
 * The class exists for the lifecycle, not for the data: `close` has to be one
 * synchronous step that stops accepting work, releases every stream the core still
 * holds and drops every file handle, and `sweep` has to be safe in a timer. Both are
 * properties of the store, so both live here rather than in the plugin.
 */
class Results implements HostResultProvider {
  readonly #store: number
  readonly #files: ResultFileBridge
  readonly #log: Pick<Logger, 'warn'>
  readonly #nowMs: () => number
  readonly #streams = new Set<ForegroundBody>()
  readonly sweepIntervalMs: number
  #closed = false

  readonly index: ResultIndexCatalog

  constructor(
    index: ResultIndexCatalog,
    store: number,
    sweepIntervalMs: number,
    files: ResultFileBridge,
    log: Pick<Logger, 'warn'>,
    nowMs: () => number,
  ) {
    this.index = index
    this.#store = store
    this.sweepIntervalMs = sweepIntervalMs
    this.#files = files
    this.#log = log
    this.#nowMs = nowMs
  }

  /** Whether the store was released; a stream asks before it reports. */
  get closed(): boolean {
    return this.#closed
  }

  /** The store handle, or the failure a call after `close` raises. */
  #live(what: string): number {
    if (this.#closed) {
      throw new CoreError('bad_frame', `cannot ${what}: the host result store is closed`)
    }
    return this.#store
  }

  /** Report a failure the caller cannot see: a stream or store that would not close. */
  warn(message: string): void {
    this.#log.warn(message)
  }

  /** Stop tracking one stream; called by its own release. */
  forget(stream: ForegroundBody): void {
    this.#streams.delete(stream)
  }

  async list(agentId: string, selector?: readonly string[]): Promise<ResultListResult> {
    const store = this.#live('list results')
    const rows = core(() => storeList(store, agentId).results)
    const infos: ResultInfo[] = rows.map((row) => ({
      id: row.id,
      bytes: row.bytes,
      lines: row.lines,
      created_s: row.createdS,
      // The wire counts seconds and the node divides the file's own mtime; the
      // truncation matches an integer division on a positive millisecond count.
      last_read_s: Math.trunc(row.modifiedMs / 1000),
      closed: row.closed,
    }))
    return core(() => readResultPage(infos, selector))
  }

  async read(agentId: string, id: string, input: ResultReadInput): Promise<ResultReadResult> {
    const store = this.#live('read a result')
    let page: ResultPage
    try {
      // No selector is `[]`, which the core turns into its own default page.
      page = storePage(store, agentId, id, input.selector ?? [])
    } catch (thrown) {
      const failure = asCoreError(thrown)
      // The core resolves the id inside the page call and answers `gone` for a
      // result it does not hold; the node names the reason and the id, and an id
      // that names no *result* (rather than a malformed one) is exactly that case.
      throw failure.code === 'gone' && failure.data === undefined
        ? new CoreError('gone', failure.message, { reason: 'result_unavailable', id })
        : failure
    }
    return {
      text: page.text,
      first_line: page.firstLine,
      last_line: page.lastLine,
      total_lines: page.totalLines,
      ...(page.nextSelector === null ? {} : { next_selector: page.nextSelector }),
      truncated: page.truncated,
      closed: page.closed,
      facts: wireFacts(page.facts),
    }
  }

  foreground(agentId: string, maxBytes: number): ForegroundResultStream {
    const store = this.#live('start a result')
    const stream = new ForegroundBody(
      this,
      core(() => streamForeground(store, agentId, maxBytes)),
    )
    this.#streams.add(stream)
    return stream
  }

  /**
   * Store one complete UTF-8 body under its owner and always allocate an
   * address for it. A background stream owns its file from creation, so this
   * does not depend on an inline budget or on the body being large enough to
   * cross one.
   */
  async store(agentId: string, body: string): Promise<StoredHostResult> {
    const store = this.#live('store a result')
    const stream = new ForegroundBody(
      this,
      core(() => streamCreate(store, agentId, 0)),
    )
    this.#streams.add(stream)
    try {
      stream.write(Buffer.from(body, 'utf8'))
      const finished = stream.finish('source-end')
      if (finished.facts.incomplete_reason === 'disconnect') {
        throw new CoreError('gone', 'the result stream did not close; its answer is unavailable', {
          reason: 'result_unavailable',
        })
      }
      const id = finished.id
      if (id === undefined) {
        throw new CoreError('gone', 'the stored result has no address', {
          reason: 'result_unavailable',
        })
      }
      return {
        id,
        bytes: finished.facts.bytes_kept,
        lines: finished.facts.total_lines,
        closed: true,
        source_complete: finished.facts.source_complete,
        head_dropped: finished.facts.head_dropped,
        partial_first_line: finished.facts.partial_first_line,
        ...(finished.facts.incomplete_reason === undefined
          ? {}
          : { incomplete_reason: finished.facts.incomplete_reason }),
        ...(finished.facts.created_s === undefined
          ? {}
          : { createdMs: finished.facts.created_s * 1000 }),
      }
    } finally {
      try {
        stream.release()
      } catch {
        // `release` is documented never to throw; cleanup must not mask the answer.
      }
    }
  }

  sweep(): SweepReport | undefined {
    if (this.#closed) return undefined
    try {
      this.index.sweep?.(this.#nowMs())
    } catch (thrown) {
      this.#log.warn(
        `result store: index sweep failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      )
    }
    try {
      return storeSweep(this.#store)
    } catch (thrown) {
      const failure = asCoreError(thrown)
      this.#log.warn(`result store: sweep failed: ${failure.message}`)
      return undefined
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    try {
      // The core drops every stream and closes every host handle it still holds.
      // This deletes nothing: only a sweep or a caller's own release removes a file.
      storeRelease(this.#store)
    } catch (thrown) {
      this.#log.warn(`result store: release failed: ${asCoreError(thrown).message}`)
    } finally {
      for (const stream of this.#streams) stream.abandon()
      this.#streams.clear()
      this.#files.close()
    }
  }
}

/**
 * One foreground result's body channel.
 *
 * The wrapper adds three things the core's raw stream handle cannot carry across
 * `u32` handles: the group boundary a write is split at, the one ceiling verdict
 * remembered for the close reason, and a lifecycle that finishes exactly once and
 * releases its handle even when the close failed.
 */
class ForegroundBody implements ForegroundResultStream {
  readonly #results: Results
  readonly #handle: number
  #ceiling = false
  #finished: ForegroundResult | undefined
  #released = false

  constructor(results: Results, handle: number) {
    this.#results = results
    this.#handle = handle
  }

  write(bytes: Uint8Array): void {
    if (this.#finished !== undefined || this.#released) {
      throw new CoreError('bad_frame', 'the result stream is already closed')
    }
    // The crossing chunk was absorbed and the core reported `ceiling` once; every
    // later byte is refused by the core anyway, so the producer's remaining output
    // is dropped without a call per chunk.
    if (this.#ceiling) return
    for (let offset = 0; offset < bytes.length; offset += GROUP_BYTES) {
      const end = Math.min(offset + GROUP_BYTES, bytes.length)
      const { verdict } = core(() => streamWrite(this.#handle, 'body', bytes.subarray(offset, end)))
      if (verdict === 'ceiling') {
        this.#ceiling = true
        return
      }
    }
  }

  finish(reason: 'source-end' | 'decode' = 'source-end'): ForegroundResult {
    if (this.#finished !== undefined) return this.#finished
    this.#assertLive()
    const handle = this.#handle
    // The reason is decided by whether the producer crossed its stop threshold,
    // not by the caller: a producer that ran into the ceiling produced a result the
    // node cancelled, and the file has to say so.
    const facts = core(() => streamFinish(handle, this.#ceiling ? 'ceiling' : reason))
    // A failed append or seal reports facts (with `disconnect`) and may leave a
    // result id behind without ever writing the `end` record. The stream's own
    // state is the authority; never publish a stream that is still open, and
    // check before releasing the handle.
    if (!core(() => streamState(handle)).closed) {
      this.#drop()
      throw new CoreError('gone', 'the result stream did not close; its answer is unavailable', {
        reason: 'result_unavailable',
      })
    }
    // The tail is read after the close: the last unterminated line only folds out
    // when the core finishes the stream.
    const tail = core(() => streamTail(handle))
    const id = core(() => streamId(handle)).id
    const finished: ForegroundResult = {
      ...(id === null ? {} : { id }),
      facts: wireFacts(facts),
      tail,
    }
    this.#finished = finished
    this.#drop()
    return finished
  }

  release(): void {
    this.#drop()
  }

  /** Mark a stream the store's own release already dropped. */
  abandon(): void {
    this.#released = true
    this.#results.forget(this)
  }

  /** Refuse work on a stream that was released or lost its store. */
  #assertLive(): void {
    if (!this.#released) return
    throw new CoreError(
      'bad_frame',
      this.#results.closed
        ? 'the host result store is closed'
        : 'the result stream was released without finish',
    )
  }

  /** Drop the core stream handle once; cleanup never throws at the caller. */
  #drop(): void {
    if (this.#released) return
    this.#released = true
    this.#results.forget(this)
    try {
      streamRelease(this.#handle)
    } catch (thrown) {
      this.#results.warn(`result stream: release failed: ${asCoreError(thrown).message}`)
    }
  }
}

/**
 * Store one program body under the calling Agent, or leave it inline.
 *
 * Small bodies never touch storage and answer `undefined`. A body past the
 * inline budget becomes one closed host result owned by `agentId`; a storage
 * failure throws instead of returning an address whose body is not readable.
 * Nothing here checks or asks for `global` permission: ownership is the trusted
 * `agentId` the caller supplies.
 *
 * @param provider - the host result plane.
 * @param agentId - the trusted owner of the produced body.
 * @param source - a UTF-8 body or the guest's streamed output.
 * @param complete - false when the output was interrupted.
 * @param inlineBytes - largest body the consumer can deliver inline.
 * @returns the stored result's facts, or `undefined` when the body fit inline.
 */
export function storeProgramOutput(
  provider: HostResultProvider,
  agentId: string,
  source: string | ForegroundResultStream,
  complete = true,
  inlineBytes = PROGRAM_INLINE_BYTES,
): StoredProgramOutput | undefined {
  const stream = typeof source === 'string' ? provider.foreground(agentId, inlineBytes) : source
  try {
    if (typeof source === 'string') stream.write(Buffer.from(source, 'utf8'))
    const finished = stream.finish(complete ? 'source-end' : 'decode')
    // A poisoned stream reports `disconnect` instead of throwing. It has no
    // readable body and must never publish an id as if storage had succeeded.
    if (finished.facts.incomplete_reason === 'disconnect') {
      throw new CoreError('gone', 'the result stream did not close; its answer is unavailable', {
        reason: 'result_unavailable',
        execution_completed: true,
      })
    }
    const id = finished.id
    if (id === undefined) return undefined
    return {
      id,
      bytes: finished.facts.bytes_kept,
      lines: finished.facts.total_lines,
      closed: true,
      ...(finished.facts.created_s === undefined
        ? {}
        : { createdMs: finished.facts.created_s * 1000 }),
      source_complete: finished.facts.source_complete,
      head_dropped: finished.facts.head_dropped,
      partial_first_line: finished.facts.partial_first_line,
      ...(finished.facts.incomplete_reason === undefined
        ? {}
        : { incomplete_reason: finished.facts.incomplete_reason }),
    }
  } finally {
    try {
      stream.release()
    } catch {
      // `release` is documented never to throw; cleanup must not mask the answer.
    }
  }
}

/**
 * Open the host result plane.
 *
 * The namespace is opened once, eagerly: the store reads the epoch, bumps it and
 * seals every result a previous process left open (with `node-shutdown`), which is
 * the one moment nothing can still be writing them. A root that cannot be prepared
 * fails here, during plugin setup, rather than on the first read.
 *
 * @param options - the namespace directory, the log, the clock and the limits.
 * @returns the provider the plugin mounts as `RuntimePorts.hostResults`.
 * @throws CoreError when the directory or the store cannot be opened.
 */
export function createHostResultProvider(options: HostResultProviderOptions): HostResultProvider {
  const nowMs = options.nowMs ?? Date.now
  const index = openResultIndex(options.path)
  const files = createResultFileBridge({
    root: options.path,
    nowMs,
    warn: (message) => options.log.warn(message),
  })
  try {
    const store = core(() =>
      openStore(options.limits === undefined ? undefined : { limits: options.limits }, files),
    )
    const opened = core(() => storeEpoch(store))
    return new Results(index, store, opened.limits.sweepIntervalMs, files, options.log, nowMs)
  } catch (thrown) {
    // Nothing was registered, but the bridge may still hold the handles the failed
    // open created; releasing them here is what keeps a refused startup from
    // leaking descriptors.
    files.close()
    throw thrown
  }
}
