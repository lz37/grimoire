import type { Json } from 'arcanist'

/** One streamed output chunk; UTF-8 byte length is bounded by the wire contract. */
export const MAX_CHUNK_BYTES = 64 * 1024

/** Split NDJSON bytes into bounded lines without retaining an oversized frame. */
export class LineReader {
  readonly #limit: number
  #chunks: Buffer[] = []
  #bytes = 0

  constructor(limit: number) {
    this.#limit = limit
  }

  /** Returns false when one frame exceeds the limit; the callback may stop early. */
  push(chunk: Buffer, onLine: (line: Buffer) => boolean): boolean {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      if (newline === -1) {
        const rest = chunk.subarray(start)
        this.#bytes += rest.length
        if (this.#bytes > this.#limit) {
          this.clear()
          return false
        }
        if (rest.length > 0) this.#chunks.push(rest)
        return true
      }
      const part = chunk.subarray(start, newline)
      const total = this.#bytes + part.length
      if (total > this.#limit) {
        this.clear()
        return false
      }
      if (part.length > 0) this.#chunks.push(part)
      const line = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks, total)
      this.#chunks = []
      this.#bytes = 0
      start = newline + 1
      if (line.length === 0) continue
      if (!onLine(line)) {
        this.clear()
        return true
      }
    }
    return true
  }

  clear(): void {
    this.#chunks = []
    this.#bytes = 0
  }
}

/** Keep a bounded stderr diagnostic tail, marking truncation explicitly. */
export class StderrTail {
  readonly #limit: number
  #tail = Buffer.alloc(0)
  #truncated = false

  constructor(limit = 8192) {
    this.#limit = limit
  }

  append(chunk: Buffer): void {
    const joined = this.#tail.length === 0 ? chunk : Buffer.concat([this.#tail, chunk])
    if (joined.length > this.#limit) {
      this.#truncated = true
      this.#tail = Buffer.from(joined.subarray(joined.length - this.#limit))
    } else {
      this.#tail = Buffer.from(joined)
    }
  }

  text(): string {
    const text = this.#tail.toString('utf8').trim()
    if (!this.#truncated) return text
    return text.length === 0 ? '[stderr truncated]' : `[stderr truncated] ${text}`
  }

  clear(): void {
    this.#tail = Buffer.alloc(0)
    this.#truncated = false
  }
}

export interface WireError {
  readonly code: string
  readonly message: string
  readonly data?: Json
}

export interface WireCall {
  readonly kind: 'call'
  readonly run: number
  readonly id: number
  readonly target: string
  readonly method: string
  readonly args: Record<string, unknown>
  readonly handle: number
  readonly generation?: string
}

export interface WireDone {
  readonly kind: 'done'
  readonly run: number
  readonly value?: Json
  readonly error?: WireError
  readonly fatal?: boolean
  readonly withdrawn?: number
  readonly streamed?: boolean
  readonly pending?: readonly number[]
}

export interface WireChunk {
  readonly kind: 'chunk'
  readonly run: number
  readonly text: string
}

export interface WireRelease {
  readonly kind: 'release'
  readonly handles: readonly number[]
}

export interface WireReady {
  readonly kind: 'ready'
  readonly run: number
}

/** The host-projected method surface a guest receiver may expose. */
export interface WireMethods {
  readonly ws: readonly string[]
  readonly node: readonly string[]
  readonly global: readonly string[]
  readonly result: readonly string[]
  readonly targets?: Readonly<Record<string, readonly string[]>>
  readonly tokens?: Readonly<Record<string, string>>
  readonly host?: readonly string[]
  readonly hostGeneration?: string
  readonly transfer?: boolean
  readonly memory?: readonly string[]
}

export type WireMessage =
  | WireCall
  | WireDone
  | WireChunk
  | WireRelease
  | WireReady
  | { readonly kind: 'seal'; readonly run: number }

export type FrameParse =
  | { readonly ok: true; readonly message: WireMessage }
  | { readonly ok: false; readonly reason: string }

type FrameObject = Readonly<Record<string, Json | undefined>>

function recordOf(value: Json | undefined): FrameObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function parseCall(raw: FrameObject): WireCall | string {
  const run = positiveInteger(raw.run)
  const id = positiveInteger(raw.id)
  const handle = positiveInteger(raw.handle)
  const args = recordOf(raw.args)
  const target = raw.target
  const method = raw.method
  const generation = raw.generation
  if (run === undefined) return 'call run must be a positive integer'
  if (id === undefined) return 'call id must be a positive integer'
  if (handle === undefined) return 'call handle must be a positive integer'
  if (args === undefined) return 'call args must be a JSON object'
  if (typeof target !== 'string') return 'call target must be a string'
  if (typeof method !== 'string') return 'call method must be a string'
  if (generation !== undefined && typeof generation !== 'string')
    return 'call generation must be a string'
  // JSON.parse produced the lossless payload; host keeps the object reference.
  return {
    kind: 'call',
    run,
    id,
    target,
    method,
    args,
    handle,
    ...(generation === undefined ? {} : { generation }),
  }
}

function parsePending(
  value: Json | undefined,
  concurrency: number,
): readonly number[] | string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return 'done.pending must be an array'
  if (value.length > concurrency)
    return `done.pending has ${value.length} entries; limit is ${concurrency}`
  const ids: number[] = []
  const seen = new Set<number>()
  for (const entry of value) {
    const id = positiveInteger(entry)
    if (id === undefined) return 'done.pending contains an invalid call id'
    if (seen.has(id)) return 'done.pending repeats a call id'
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function parseDone(raw: FrameObject, concurrency: number): WireDone | string {
  const run = positiveInteger(raw.run)
  if (run === undefined) return 'done run must be a positive integer'
  const fatal = raw.fatal
  if (fatal !== undefined && typeof fatal !== 'boolean') return 'done.fatal must be a boolean'
  const streamed = raw.streamed
  if (streamed !== undefined && typeof streamed !== 'boolean')
    return 'done.streamed must be a boolean'
  const withdrawn = raw.withdrawn === undefined ? undefined : nonNegativeInteger(raw.withdrawn)
  if (raw.withdrawn !== undefined && withdrawn === undefined)
    return 'done.withdrawn must be a non-negative integer'
  const pending = parsePending(raw.pending, concurrency)
  if (typeof pending === 'string') return pending
  let error: WireError | undefined
  if (raw.error !== undefined) {
    const envelope = recordOf(raw.error)
    const code = envelope?.code
    const message = envelope?.message
    if (envelope === undefined || typeof code !== 'string' || typeof message !== 'string')
      return 'done.error must carry string code and message'
    error = {
      code,
      message,
      ...(envelope.data === undefined ? {} : { data: envelope.data }),
    }
  }
  return {
    kind: 'done',
    run,
    ...(raw.value === undefined ? {} : { value: raw.value }),
    ...(error === undefined ? {} : { error }),
    ...(fatal === undefined ? {} : { fatal }),
    ...(withdrawn === undefined ? {} : { withdrawn }),
    ...(streamed === undefined ? {} : { streamed }),
    ...(pending === undefined ? {} : { pending }),
  }
}

function parseChunk(raw: FrameObject): WireChunk | string {
  const run = positiveInteger(raw.run)
  if (run === undefined) return 'chunk run must be a positive integer'
  const text = raw.text
  if (typeof text !== 'string') return 'chunk text must be a string'
  if (Buffer.byteLength(text, 'utf8') > MAX_CHUNK_BYTES)
    return `chunk exceeds ${MAX_CHUNK_BYTES} UTF-8 bytes`
  return { kind: 'chunk', run, text }
}

function parseRelease(raw: FrameObject): WireRelease | string {
  if (!Array.isArray(raw.handles)) return 'release handles must be an array'
  const handles: number[] = []
  for (const value of raw.handles) {
    const handle = positiveInteger(value)
    if (handle === undefined) return 'release handles must be positive safe integers'
    handles.push(handle)
  }
  return { kind: 'release', handles }
}

/** Parse one bounded NDJSON frame without recursively copying its payload. */
export function parseFrame(line: string | Buffer, concurrency: number): FrameParse {
  let raw: Json
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- JSON.parse without a reviver only returns JSON values.
    raw = JSON.parse(typeof line === 'string' ? line : line.toString('utf8'))
  } catch {
    return { ok: false, reason: 'Incoming worker message is not valid JSON' }
  }
  const message = recordOf(raw)
  if (message === undefined || typeof message.kind !== 'string')
    return { ok: false, reason: 'Incoming worker message has no kind' }
  switch (message.kind) {
    case 'call': {
      const parsed = parseCall(message)
      return typeof parsed === 'string'
        ? { ok: false, reason: `Incoming worker call is malformed: ${parsed}` }
        : { ok: true, message: parsed }
    }
    case 'done': {
      const parsed = parseDone(message, concurrency)
      return typeof parsed === 'string'
        ? { ok: false, reason: `Incoming worker done is malformed: ${parsed}` }
        : { ok: true, message: parsed }
    }
    case 'chunk': {
      const parsed = parseChunk(message)
      return typeof parsed === 'string'
        ? { ok: false, reason: `Incoming worker chunk is malformed: ${parsed}` }
        : { ok: true, message: parsed }
    }
    case 'release': {
      const parsed = parseRelease(message)
      return typeof parsed === 'string'
        ? { ok: false, reason: `Incoming worker release is malformed: ${parsed}` }
        : { ok: true, message: parsed }
    }
    case 'seal':
    case 'ready': {
      const run = positiveInteger(message.run)
      return run === undefined
        ? { ok: false, reason: `Incoming worker ${message.kind} has invalid run` }
        : { ok: true, message: { kind: message.kind, run } }
    }
    default:
      return { ok: false, reason: `Incoming worker message kind '${message.kind}' is unknown` }
  }
}
