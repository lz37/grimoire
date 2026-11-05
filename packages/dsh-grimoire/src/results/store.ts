/**
 * The in-memory result store behind the `result` tool.
 *
 * A snapshot exists only for output a producer could not afford to leave in the
 * conversation. It is scoped to the Agent that produced it, has no durable
 * form, and disappears with that Agent or the plugin. The store holds text, not
 * typed values: the producer keeps its native system value and only projects a
 * bounded preview to the model.
 *
 * TTL is sliding on reads; size is capped per Agent and enforced by evicting
 * the least-recently-used snapshot. A single oversize snapshot is refused
 * before it can displace the Agent's useful results.
 */
import { randomBytes } from 'node:crypto'

/** Default lifetime of an untouched snapshot: one hour. */
export const RESULT_TTL_MS = 60 * 60 * 1000

/** Default per-Agent byte budget: 64 MiB. */
export const RESULT_MAX_BYTES_PER_AGENT = 64 * 1024 * 1024

/** Explicit result-store limits, as supplied by plugin configuration. */
export interface ResultConfig {
  /** Milliseconds an unread snapshot remains alive; every read refreshes it. */
  readonly ttlMs: number
  /** Maximum UTF-8 bytes retained for one Agent. */
  readonly maxBytesPerAgent: number
}

/** One immutable snapshot, as stored. */
export interface StoredResult {
  /** Unguessable, URL-safe one-segment id. */
  readonly id: string
  /** The complete model-facing text; always valid UTF-8. */
  readonly text: string
  /** UTF-8 byte length of {@link text}. */
  readonly bytes: number
  /** Wall-clock creation instant, for diagnostics and LRU ordering. */
  readonly createdAt: number
  /** Last read instant; TTL and LRU both run from here. */
  readonly accessedAt: number
}

/** A result that cannot fit the per-Agent byte budget. */
export class ResultTooLargeError extends Error {
  readonly code = 'result_too_large'

  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`result is ${bytes} bytes, above the ${limit}-byte per-Agent result limit`)
    this.name = 'ResultTooLargeError'
  }
}

/** One Agent's live snapshots, in least- to most-recently-used order. */
interface Bucket {
  readonly entries: Map<string, StoredResult>
  bytes: number
}

/** Optional clock and id source, kept injectable for deterministic tests. */
export interface ResultStoreOptions extends Partial<ResultConfig> {
  readonly now?: () => number
  readonly id?: () => string
}

/**
 * Create one unguessable, URL-safe id.
 * @returns 24 base64url characters (18 random bytes).
 */
function randomId(): string {
  return randomBytes(18).toString('base64url')
}

/** Per-Agent immutable result snapshots with sliding TTL and LRU. */
export class ResultStore {
  readonly #ttlMs: number
  readonly #maxBytes: number
  readonly #now: () => number
  readonly #id: () => string
  readonly #buckets = new Map<string, Bucket>()
  /** Values whose model projection was replaced by a snapshot URI. */
  readonly #projections = new WeakMap<object, string>()

  constructor(options: ResultStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? RESULT_TTL_MS
    this.#maxBytes = options.maxBytesPerAgent ?? RESULT_MAX_BYTES_PER_AGENT
    this.#now = options.now ?? Date.now
    this.#id = options.id ?? randomId
    if (!Number.isSafeInteger(this.#ttlMs) || this.#ttlMs <= 0) {
      throw new Error('result ttlMs must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes <= 0) {
      throw new Error('result maxBytesPerAgent must be a positive safe integer')
    }
  }

  /**
   * Save one complete text projection for an Agent.
   *
   * @param agent - the Agent that may read it back.
   * @param text - complete model-facing text.
   * @returns the stored snapshot, including its id.
   * @throws ResultTooLargeError when one snapshot exceeds the whole budget.
   */
  save(agent: string, text: string): StoredResult {
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.#maxBytes) throw new ResultTooLargeError(bytes, this.#maxBytes)
    const now = this.#now()
    const bucket = this.#bucket(agent)
    this.#expire(bucket, now)

    let id = this.#id()
    while (bucket.entries.has(id)) id = this.#id()
    const stored: StoredResult = {
      id,
      text,
      bytes,
      createdAt: now,
      accessedAt: now,
    }
    bucket.entries.set(id, stored)
    bucket.bytes += bytes
    this.#evict(bucket)
    return stored
  }

  /**
   * Every live snapshot one Agent owns, oldest first.
   *
   * This is the listing the `result` tool answers with when no id is given, so
   * it reports what a read would still find rather than what was ever stored:
   * expired entries are dropped here exactly as they would be on access, and a
   * bucket that is empty afterwards is gone from the store. The entries are the
   * stored values, not copies — a caller renders them and never mutates them.
   *
   * @param agent - the Agent whose snapshots are being listed.
   * @returns the live snapshots in creation order (Map insertion order).
   */
  list(agent: string): StoredResult[] {
    const bucket = this.#buckets.get(agent)
    if (bucket === undefined) return []
    this.#expire(bucket, this.#now())
    return [...bucket.entries.values()]
  }

  /**
   * Read one snapshot for its owning Agent and refresh its TTL/LRU position.
   *
   * @param agent - the Agent making the read.
   * @param id - the addressed snapshot id.
   * @returns the snapshot, or undefined when it is missing, expired, or owned
   *   by another Agent.
   */
  read(agent: string, id: string): StoredResult | undefined {
    const bucket = this.#buckets.get(agent)
    if (bucket === undefined) return undefined
    const now = this.#now()
    const stored = bucket.entries.get(id)
    if (stored === undefined) return undefined
    if (now - stored.accessedAt >= this.#ttlMs) {
      this.#delete(bucket, id)
      return undefined
    }
    // Map insertion order is the LRU order: delete and reinsert on touch.
    bucket.entries.delete(id)
    const touched: StoredResult = { ...stored, accessedAt: now }
    bucket.entries.set(id, touched)
    return touched
  }

  /** Drop every snapshot belonging to one Agent. */
  disposeAgent(agent: string): boolean {
    const bucket = this.#buckets.get(agent)
    if (bucket === undefined) return false
    this.#buckets.delete(agent)
    return true
  }

  /** Drop every snapshot in the store, normally at plugin unload. */
  dispose(): void {
    this.#buckets.clear()
  }

  /**
   * Remember that one call's model projection lives at {@link uri}.
   *
   * dsh detaches the result value before rendering, so the stable object shared
   * by execute and render is the call's arguments object, not the returned value.
   */
  remember(call: object, uri: string): void {
    this.#projections.set(call, uri)
  }

  /** The snapshot URI whose preview stands in for one call, when one does. */
  projection(call: object): string | undefined {
    return this.#projections.get(call)
  }

  #bucket(agent: string): Bucket {
    let bucket = this.#buckets.get(agent)
    if (bucket === undefined) {
      bucket = { entries: new Map(), bytes: 0 }
      this.#buckets.set(agent, bucket)
    }
    return bucket
  }

  #expire(bucket: Bucket, now: number): void {
    for (const [id, stored] of bucket.entries) {
      if (now - stored.accessedAt >= this.#ttlMs) this.#delete(bucket, id)
    }
  }

  #evict(bucket: Bucket): void {
    while (bucket.bytes > this.#maxBytes) {
      const oldest = bucket.entries.keys().next()
      if (oldest.done === true) return
      this.#delete(bucket, oldest.value)
    }
  }

  #delete(bucket: Bucket, id: string): void {
    const stored = bucket.entries.get(id)
    if (stored === undefined) return
    bucket.entries.delete(id)
    bucket.bytes -= stored.bytes
  }
}
