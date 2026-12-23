/**
 * The Node loader for the shared Rust `result-core`, reached through its generated
 * WASM binding.
 *
 * This package carries no result logic. Every rule — the JSONL records, the
 * `<epoch>-<counter>` id, folding, the tail, `Y`/`Yp`/`D`, paging with its
 * `next_selector`, the idle/absolute/quota sweep — is decided inside the same Rust
 * crate the node's native provider calls. The loader only:
 *
 * 1. passes the host's synchronous storage adapter (`bridge`) across the boundary
 *    once, at `openStore`, including its optional fresh-epoch seed;
 * 2. decodes the small JSON answers; and
 * 3. splits the `[u32 LE header length][header JSON][body]` frames the page and
 *    tail calls return, so a body is never re-encoded as JSON.
 *
 * The host adapter owns every byte: which directory a key lives in, which open
 * file a handle names, what the clock reads, and how a failure is spelled. Nothing
 * here reads the filesystem, the clock or the environment.
 */
import { createRequire } from 'node:module'

/** Lossless JSON, as the wire and the tool results speak it. */
export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json }

/** The limits one host store obeys, as the core names them. */
export interface ResultLimits {
  retain: number
  compactAt: number
  discard: number
  idleTtlMs: number
  maxLifetimeMs: number
  quota: number
  sweepIntervalMs: number
}

/** A shallow patch over the core's default limits. */
export interface ResultLimitOverrides {
  retain?: number
  compactAt?: number
  discard?: number
  idleTtlMs?: number
  maxLifetimeMs?: number
  quota?: number
  sweepIntervalMs?: number
}

/** One file an adapter listed. */
export interface ScannedEntry {
  /** The opaque key the core built: `<agent32>-<epoch>-<n>.jsonl`, `epoch`, `*.tmp`. */
  key: string
  /** Bytes the file holds. */
  bytes: number
  /** The file's own modification time, in milliseconds since the Unix epoch. */
  modifiedMs: number
}

/**
 * The host's synchronous storage, clock and warning adapter.
 *
 * Every method is synchronous and answers before it returns. A call that cannot do
 * what it was asked throws `{ code, message, dataJson? }`: `code` is the wire code
 * the host would raise, `dataJson` is its payload already rendered as JSON text.
 * The adapter owns the namespace and every path decision; a key is opaque, flat and
 * safe to join into that namespace.
 */
export interface ResultHostBridge {
  storage: {
    /** Create a file that must not exist yet, and open it for appending. */
    create(key: string): number
    /** Create or truncate a file, and open it for writing. */
    replace(key: string): number
    /** Open an existing file for appending. */
    append(key: string): number
    /** Open an existing file for reading. */
    open(key: string): number
    /** The size of one file in bytes. */
    len(key: string): number
    /** Atomically replace `to` with `from`. */
    rename(from: string, to: string): void
    /** Remove one file. */
    remove(key: string): void
    /** Slide one file's idle clock. */
    touch(key: string): void
    /** Every file in the namespace, in any order. */
    scan(): readonly ScannedEntry[]
  }
  append: {
    /** Append bytes; the answer is how many were taken. */
    write(file: number, bytes: Uint8Array): number
    /** The durability point before a rename. */
    sync(file: number): void
    /** Release one write handle. */
    close(file: number): void
  }
  source: {
    /** Read at most `max` bytes from the current position. */
    read(file: number, max: number): Uint8Array
    /** Seek and report the new absolute position; `whence` is 0, 1 or 2. */
    seek(file: number, offset: number, whence: 0 | 1 | 2): number
    /** Release one read handle. */
    close(file: number): void
  }
  host: {
    /** Milliseconds since the Unix epoch. */
    nowMs(): number
    /**
     * Decimal u64 string for a fresh namespace's first epoch. Optional: an
     * absent method keeps the deterministic default of 1 for test harnesses.
     */
    initialEpoch?(): string
    /** Report a failed write, rewrite or close the caller cannot see. */
    warn(message: string): void
  }
}

/** One non-text part of a result. */
export interface ResultFactPart {
  index: number
  kind: 'text' | 'structured' | 'image' | 'audio' | 'resource'
  mime?: string
  bytes: number
  stored: boolean
}

/** Why a result is not the whole of what its producer wrote. */
export type IncompleteReason = 'ceiling' | 'disconnect' | 'decode' | 'node-shutdown'

/** Why a stream stopped growing. */
export type ResultEndReason = 'source-end' | 'ceiling' | 'disconnect' | 'decode' | 'node-shutdown'

/**
 * What actually happened to one result.
 *
 * These are the node's protocol facts, field for field, including their `snake_case`
 * spelling: the bridge converts no names and recomputes no number.
 */
export interface ResultFacts {
  created_s?: number
  /** Folded bytes the producer wrote, whether or not they are still stored. */
  bytes_seen: number
  /** Bytes the result still holds. */
  bytes_kept: number
  /** Highest line number the result holds, dropped lines included. */
  total_lines: number
  /** Whole lines were dropped from the head to stay within the retention budget. */
  head_dropped: boolean
  /** The first line the result holds is only the tail of a larger line. */
  partial_first_line: boolean
  /** The producer reached its own end. */
  source_complete: boolean
  incomplete_reason?: IncompleteReason
  exit_code?: number
  signal?: string
  duration_ms?: number
  parts?: readonly ResultFactPart[]
}

/** One page of real lines, rendered the way the model reads them. */
export interface ResultPage {
  /** The rendered lines, joined by newlines; line numbers are suppressed under `raw`. */
  text: string
  /** Bytes of `text`; the frame carried them as a body, not as JSON. */
  textBytes: number
  /** `l` of the first record the file still holds. */
  firstLine: number
  /** `l` of the last line this page returned, or 0 when it returned none. */
  lastLine: number
  /** The highest `l` the file has ever held, dropped lines included. */
  totalLines: number
  /** Bytes the file holds. */
  bytes: number
  /** What to read next, when whole lines remain unread; `null` when everything was returned. */
  nextSelector: string[] | null
  /** The selector left lines unread after this page. */
  truncated: boolean
  /** Lines were dropped from the head of this result. */
  headDropped: boolean
  /** The first line the file holds is only the tail of a larger line. */
  partialFirstLine: boolean
  /** The result has an `end` record, so no producer can append to it any more. */
  closed: boolean
  /** Why it ended, when it is closed; `null` while it is open. */
  endReason: ResultEndReason | null
  /** The facts this page implies. */
  facts: ResultFacts
}

/** The rendered suffix of every channel. */
export interface ResultTail {
  stdout: string
  stderr: string
  body: string
}

/** The identity of one stream, once it has a file. */
export interface ResultStreamId {
  id: string | null
  key: string | null
}

/** What a stream is right now, without closing it. */
export interface ResultStreamState {
  id: string | null
  key: string | null
  /** The result is closed: an `end` record reached the file. */
  closed: boolean
  /** Bytes the result holds. */
  bytes: number
  /** Highest line number the result has reached. */
  lines: number
}

/** What `openStore` and `storeEpoch` report. */
export interface OpenStoreResult {
  /** Exact decimal u64 string: a full 64-bit epoch never crosses as a JS number. */
  epoch: string
  limits: ResultLimits
}

/** One stored result, as a listing reports it. */
export interface ResultFileInfo {
  key: string
  id: string
  createdS: number
  modifiedMs: number
  bytes: number
  closed: boolean
  lines: number
}

/** What one sweep did. */
export interface SweepReport {
  /** Bytes the namespace actually lost. */
  freed: number
  /** Files removed. */
  removed: number
  /** Files the sweep wanted to remove and could not. */
  failed: number
}

/** What one write decided. */
export interface WriteVerdict {
  /** `ceiling` is reported once, on the chunk that crossed the stop threshold. */
  verdict: 'continue' | 'ceiling'
}

/**
 * One failure, in the shape the node's provider raises.
 *
 * `code` is a protocol code (`gone`, `bad_frame`, `precondition_failed`,
 * `upstream_error`) — a host's own vocabulary selects the `io::ErrorKind` it is
 * derived from and never leaks as a code. `message` and `data` are the host's own
 * when the host refused the call.
 */
export class ResultCoreError extends Error {
  declare readonly code: string
  declare readonly data?: Json

  constructor(code: string, message: string, data?: Json) {
    super(message)
    this.name = 'ResultCoreError'
    this.code = code
    this.data = data
  }
}

const require = createRequire(import.meta.url)

/**
 * The generated CommonJS module: one function per export, and the only place in this
 * package where a value crosses into Rust. Arguments are primitives (or the bridge
 * object, passed through untouched); answers are JSON text or a byte frame.
 *
 * `lib/result_core_wasm.d.ts` is generated from the Rust crate, so this hand-written
 * face is the one place the loader restates its shape to the compiler; it is checked
 * against runtime behaviour by the conformance corpus, not by the compiler.
 */
interface WasmCore {
  open_store(config: string, bridge: ResultHostBridge): number
  store_epoch(store: number): string
  store_resolve(store: number, agent: string | undefined, id: string): string
  store_list(store: number, agent: string | undefined): string
  store_page(
    store: number,
    agent: string | undefined,
    id: string,
    selector: readonly string[],
  ): Uint8Array
  store_sweep(store: number): string
  store_release(store: number): string
  stream_foreground(store: number, agent: string | undefined, maxBytes: number): number
  stream_create(store: number, agent: string | undefined, maxBytes: number): number
  stream_attach(store: number, agent: string | undefined, id: string, maxBytes: number): number
  stream_write(stream: number, channel: string, bytes: Uint8Array): string
  stream_finish(stream: number, reason: string): string
  stream_tail(stream: number): Uint8Array
  stream_id(stream: number): string
  stream_state(stream: number): string
  stream_page(stream: number, selector: readonly string[]): Uint8Array
  stream_release(stream: number): string
}

/**
 * The `require` base is the package root, not the output directory: this file emits
 * to `dist/`, and `lib/` is generated beside it.
 */
const core: WasmCore = require('../lib/result_core_wasm.js')

/** The one decoder for every text body: the core writes UTF-8. */
const UTF8 = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })

/**
 * Project one thrown value from the core into a `ResultCoreError`.
 *
 * The core throws the native protocol projection as JSON text; anything else is a
 * defect in the transport and leaves as `bad_frame` rather than as a bare string.
 */
function decodeFailure(thrown: unknown): ResultCoreError {
  const payload: unknown = thrown instanceof Error ? thrown.message : thrown
  if (typeof payload !== 'string') {
    return new ResultCoreError('bad_frame', `result core failed: ${String(payload)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return new ResultCoreError('bad_frame', payload)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return new ResultCoreError('bad_frame', payload)
  }
  const failure = parsed as { readonly code?: unknown; readonly message?: unknown; data?: Json }
  if (typeof failure.message !== 'string') {
    return new ResultCoreError('bad_frame', payload)
  }
  const code = typeof failure.code === 'string' ? failure.code : 'bad_frame'
  return new ResultCoreError(code, failure.message, failure.data)
}

function guard<T>(call: () => T): T {
  try {
    return call()
  } catch (thrown) {
    throw decodeFailure(thrown)
  }
}

function decode<T>(text: string): T {
  return JSON.parse(text) as T
}

/** Split one frame into its header and its body. */
function split<T>(bytes: Uint8Array): { header: T; body: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const length = view.getUint32(0, true)
  const header = decode<T>(UTF8.decode(bytes.subarray(4, 4 + length)))
  const body = bytes.subarray(4 + length)
  return { header, body }
}

/** The page header: every field of a page except the body-carried `text`. */
type PageHeader = Omit<ResultPage, 'text'>

/** One page: the header plus its text body. */
function pageOf(bytes: Uint8Array): ResultPage {
  const { header, body } = split<PageHeader>(bytes)
  return { ...header, text: UTF8.decode(body) }
}

/** One channel's range inside a tail body. */
interface TailRange {
  readonly offset: number
  readonly bytes: number
}

/** The tail header: one byte range per channel. */
interface TailHeader {
  readonly stdout: TailRange
  readonly stderr: TailRange
  readonly body: TailRange
}

/** One tail: the three channel ranges decoded out of one body. */
function tailOf(bytes: Uint8Array): ResultTail {
  const { header, body } = split<TailHeader>(bytes)
  const channel = (name: keyof TailHeader): string => {
    const { offset, bytes: length } = header[name]
    return UTF8.decode(body.subarray(offset, offset + length))
  }
  return {
    stdout: channel('stdout'),
    stderr: channel('stderr'),
    body: channel('body'),
  }
}

/**
 * Open one host store: read the epoch, bump it, and seal what a previous process
 * left open.
 *
 * `bridge` is the host's synchronous adapter:
 *
 * ```ts
 * {
 *   storage: { create, replace, append, open, len, rename, remove, touch, scan },
 *   append: { write, sync, close },
 *   source: { read, seek, close },
 *   host: { nowMs, warn },
 * }
 * ```
 *
 * A refused call throws `{ code, message, dataJson? }`; `dataJson` is the payload
 * as JSON text.
 */
export function openStore(
  config: { readonly limits?: ResultLimitOverrides } | undefined,
  bridge: ResultHostBridge,
): number {
  return guard(() => core.open_store(JSON.stringify(config ?? {}), bridge))
}

/** The epoch this store opened with, and the limits it enforces. */
export function storeEpoch(store: number): OpenStoreResult {
  return decode<OpenStoreResult>(guard(() => core.store_epoch(store)))
}

/** Resolve one model-visible id inside one agent's results. */
export function storeResolve(
  store: number,
  agent: string | undefined,
  id: string,
): { key: string } {
  return decode<{ key: string }>(guard(() => core.store_resolve(store, agent ?? undefined, id)))
}

/** Every result this agent still holds, oldest first. */
export function storeList(
  store: number,
  agent: string | undefined,
): { results: readonly ResultFileInfo[] } {
  return decode<{ results: readonly ResultFileInfo[] }>(
    guard(() => core.store_list(store, agent ?? undefined)),
  )
}

/**
 * One page of one stored result, resolving the id and sliding its idle clock the
 * way `result.read` does.
 */
export function storePage(
  store: number,
  agent: string | undefined,
  id: string,
  selector: readonly string[],
): ResultPage {
  return pageOf(guard(() => core.store_page(store, agent ?? undefined, id, selector ?? [])))
}

/** One sweep: idle and absolute lifetime first, then the quota. */
export function storeSweep(store: number): SweepReport {
  return decode<SweepReport>(guard(() => core.store_sweep(store)))
}

/**
 * Dispose one store: release every stream created from it, close every host file
 * handle and drop every JS callback the bridge held.
 *
 * This is the host's shutdown path; it deletes nothing. A result stays exactly as it
 * was, and a stream released without `streamFinish` leaves an open file that the next
 * `openStore` seals with `node-shutdown`.
 */
export function storeRelease(store: number): Record<string, never> {
  return decode<Record<string, never>>(guard(() => core.store_release(store)))
}

/** A foreground stream: buffered in memory until it crosses its inline budget. */
export function streamForeground(
  store: number,
  agent: string | undefined,
  maxBytes: number,
): number {
  return guard(() => core.stream_foreground(store, agent ?? undefined, maxBytes ?? 0))
}

/** A background stream: the file exists before the first byte does. */
export function streamCreate(store: number, agent: string | undefined, maxBytes: number): number {
  return guard(() => core.stream_create(store, agent ?? undefined, maxBytes ?? 0))
}

/** Attach to a result whose producer is gone. */
export function streamAttach(
  store: number,
  agent: string | undefined,
  id: string,
  maxBytes: number,
): number {
  return guard(() => core.stream_attach(store, agent ?? undefined, id, maxBytes ?? 0))
}

/** Append one chunk of bytes from one channel; answers `{ verdict }`. */
export function streamWrite(
  stream: number,
  channel: 'stdout' | 'stderr' | 'body',
  bytes: Uint8Array,
): WriteVerdict {
  return decode<WriteVerdict>(guard(() => core.stream_write(stream, channel, bytes)))
}

/** Close the stream and report the facts the core decided. */
export function streamFinish(stream: number, reason: ResultEndReason): ResultFacts {
  return decode<ResultFacts>(guard(() => core.stream_finish(stream, reason)))
}

/** The tail of every channel. */
export function streamTail(stream: number): ResultTail {
  return tailOf(guard(() => core.stream_tail(stream)))
}

/** The id and key of one stream, once it has a file. */
export function streamId(stream: number): ResultStreamId {
  return decode<ResultStreamId>(guard(() => core.stream_id(stream)))
}

/** What the stream is right now, without closing it. */
export function streamState(stream: number): ResultStreamState {
  return decode<ResultStreamState>(guard(() => core.stream_state(stream)))
}

/** One page of one live stream. */
export function streamPage(stream: number, selector: readonly string[]): ResultPage {
  return pageOf(guard(() => core.stream_page(stream, selector ?? [])))
}

/** Drop one stream handle. */
export function streamRelease(stream: number): Record<string, never> {
  return decode<Record<string, never>>(guard(() => core.stream_release(stream)))
}
