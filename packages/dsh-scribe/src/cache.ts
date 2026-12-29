import { createHash } from 'node:crypto'

import { Redis } from 'ioredis'

const CACHE_VERSION = 1
const CACHE_TTL_SECONDS = 900
const MAX_CACHE_BYTES = 256 * 1024

export interface ChunkReference {
  readonly first: number
  readonly digest: string
}

export interface HistoryCacheStats {
  readonly hits: number
  readonly misses: number
  readonly rejected: number
  readonly unavailable: number
  readonly postgresChunks: number
}

/** Match Redis bytes against the exact PostgreSQL commit, not just their shape or sequence. */
export function chunkDigest(document: string): string {
  return createHash('sha256').update(document).digest('hex')
}

export class HistoryCache {
  private readonly redis: Redis
  private available = false
  private readonly counters = { hits: 0, misses: 0, rejected: 0, unavailable: 0, postgresChunks: 0 }

  constructor(
    url: string,
    private readonly scope: readonly [storeId: string, deployment: string],
    private readonly warn: (message: string) => void,
  ) {
    this.redis = new Redis(url, {
      lazyConnect: true,
      connectionName: `dsh-scribe:${scope[1]}`,
      enableOfflineQueue: false,
      enableReadyCheck: false,
      retryStrategy: null,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 1_000,
      commandTimeout: 500,
    })
    this.redis.on('error', () => {}) // Read and connect failures are handled at their call boundaries.
  }

  async start(): Promise<void> {
    try {
      await this.redis.connect()
      // The driver's handshake can report ready after a rejected SELECT.
      const database = this.redis.options.db ?? 0
      if (database !== 0) await this.redis.select(database)
      this.available = true
    } catch {
      this.warn('Scribe Redis history cache is unavailable; using PostgreSQL')
      this.redis.disconnect()
    }
  }

  stats(): HistoryCacheStats {
    return { ...this.counters }
  }

  /** Called only after PostgreSQL confirms the visible session and the committed range. */
  async read(
    id: string,
    generation: string,
    references: readonly ChunkReference[],
    fetch: (needed: readonly ChunkReference[]) => Promise<ReadonlyMap<number, string>>,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    if (references.length === 0) return []
    const keys = references.map(
      ({ first, digest }) =>
        `dsh-scribe:history:${CACHE_VERSION}:${JSON.stringify([...this.scope, id, generation, first, digest])}`,
    )
    let cached: (string | null)[] | undefined
    try {
      if (this.available && this.redis.status === 'ready') cached = await this.redis.mget(keys)
    } catch {
      // PostgreSQL below is still authoritative and must answer independently.
    }
    signal?.throwIfAborted()
    const documents = new Map<number, string>()
    const missing: ChunkReference[] = []
    for (const [index, ref] of references.entries()) {
      const document = cached?.[index]
      if (document == null) {
        if (cached === undefined) this.counters.unavailable++
        else this.counters.misses++
      } else if (
        Buffer.byteLength(document) <= MAX_CACHE_BYTES &&
        chunkDigest(document) === ref.digest
      ) {
        this.counters.hits++
        documents.set(ref.first, document)
        continue
      } else {
        this.counters.rejected++
      }
      missing.push(ref)
    }
    if (missing.length > 0) {
      const restored = await fetch(missing)
      this.counters.postgresChunks += restored.size
      for (const [first, document] of restored) documents.set(first, document)
      if (this.available && this.redis.status === 'ready') {
        const pipeline = this.redis.pipeline()
        for (const [index, ref] of references.entries()) {
          const document = restored.get(ref.first)
          if (document !== undefined && Buffer.byteLength(document) <= MAX_CACHE_BYTES) {
            pipeline.set(keys[index], document, 'EX', CACHE_TTL_SECONDS)
          }
        }
        if (pipeline.length > 0) {
          try {
            await pipeline.exec()
          } catch {
            // Cache publication is not part of reading or committing storage.
          }
        }
      }
    }
    signal?.throwIfAborted()
    return references.map(({ first }) => {
      const document = documents.get(first)
      if (document === undefined) throw new Error('Scribe did not load a committed history chunk')
      return document
    })
  }

  close(): void {
    this.available = false
    this.redis.disconnect()
  }
}
