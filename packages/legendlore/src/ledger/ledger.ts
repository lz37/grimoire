import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { MemoryError } from '#legendlore/common/errors'
import { ensureFactClaims } from '#legendlore/ledger/fact-claims'
import { LegendReplay } from '#legendlore/ledger/recovery'
import { openLegendDatabase, readGeneration, writeTransaction } from '#legendlore/ledger/sqlite'
import { submitRecord } from '#legendlore/ledger/submission'
import { MAX_SYNC_ATTEMPTS } from '#legendlore/ledger/transitions'

import type { DatabaseSync } from 'node:sqlite'

import type { RemoteScope } from '#legendlore/common/remote'
import type { LegendContext, LegendMode, RemoteMemory } from '#legendlore/common/types'

interface SourceBackend {
  readonly name: string
  /** Stable, non-secret storage identity, excluding credentials and timeouts. */
  readonly namespace: string
  readonly fallback: boolean
  readonly client: RemoteMemory
}

/** One durable storage domain shared by the selected provider and its optional originals. */
export class Ledger {
  readonly db: DatabaseSync
  readonly remoteName: string
  readonly client: RemoteMemory | undefined
  readonly mode: LegendMode
  readonly #salt: string
  readonly activeSends = new Set<string>()
  readonly replay: LegendReplay
  closed = false

  constructor(directory: string, config?: SourceBackend) {
    if (directory.length === 0) throw new Error('legend store directory must not be empty')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.mode = config === undefined ? 'local' : config.fallback ? 'dual' : 'external'
    const domain =
      config === undefined
        ? 'local'
        : `${this.mode}-${createHash('sha256')
            .update(`${config.namespace}\0${this.mode}`)
            .digest('hex')
            .slice(0, 16)}`
    const { db, salt } = openLegendDatabase(join(directory, `legend-${domain}.sqlite`))
    ensureFactClaims(db)
    this.db = db
    this.#salt = salt
    this.remoteName = config?.name ?? 'local'
    this.client = config?.client
    this.replay = new LegendReplay({
      db,
      activeSends: this.activeSends,
      maxAttempts: MAX_SYNC_ATTEMPTS,
      write: <T>(work: (db: DatabaseSync) => T): T => this.write(work),
      remote: () => this.remote(),
      remoteScope: (ctx) => this.remoteScope(ctx),
      submitRecord: (ctx, id, revision) => submitRecord(this, ctx, id, revision),
    })
  }

  /** Invalidation counter: changes after any changed record or observed metadata. */
  get generation(): number {
    return readGeneration(this.db)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  remote(): RemoteMemory {
    if (this.client === undefined) {
      throw new MemoryError('upstream_error', 'memory provider is not configured', {
        reason: 'unconfigured',
      })
    }
    return this.client
  }

  remoteScope(ctx: LegendContext, beforeWrite?: () => void): RemoteScope {
    const digest = createHash('sha256').update(ctx.space).digest('hex').slice(0, 16)
    return {
      key: `lore-${this.#salt}-${digest}`,
      signal: ctx.signal,
      enhancementSignal: ctx.enhancementSignal,
      check: () => ctx.check(),
      verify: (signal) => ctx.verify(signal),
      ...(beforeWrite === undefined ? {} : { beforeWrite }),
    }
  }

  write<T>(work: (db: DatabaseSync) => T): T {
    if (this.closed) throw new Error('legend store is closed')
    return writeTransaction(this.db, work)
  }
}
