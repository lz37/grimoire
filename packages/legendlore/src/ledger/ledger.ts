import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { MemoryError } from '#legendlore/common/errors'
import {
  ensureSourceProvenance,
  originMarker,
  readSourceProvenance,
  saveSourceProvenance,
  sourceProof,
  verifySourceVersion,
} from '#legendlore/common/source-domain'
import { ensureFactClaims } from '#legendlore/ledger/fact-claims'
import { LegendReplay } from '#legendlore/ledger/recovery'
import { openLegendDatabase, readGeneration, writeTransaction } from '#legendlore/ledger/sqlite'

import type { DatabaseSync } from 'node:sqlite'

import type { MemoryItem } from '#legendlore/common/memory'
import type {
  RemoteRecord,
  RemoteScope,
  SourceProvenance,
  SourceVersion,
} from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { LegendContext, LegendMode, RemoteMemory } from '#legendlore/common/types'

interface SourceBackend {
  readonly name: string
  /** Stable, non-secret storage identity, excluding credentials and timeouts. */
  readonly namespace: string
  readonly client: RemoteMemory
  /** Trusted cross-client domain; absent in standalone mode. */
  readonly domain?: SourceDomain
}

/** One ledger per local store or external delivery and provenance domain. */
export class Ledger {
  readonly db: DatabaseSync
  readonly remoteName: string
  readonly client: RemoteMemory | undefined
  readonly mode: LegendMode
  readonly domain: SourceDomain | undefined
  readonly #salt: string
  readonly activeSends = new Set<string>()
  readonly replay: LegendReplay
  /** Read-only evidence lives only as long as the delivered object, never in remote_items. */
  readonly displays = new WeakMap<MemoryItem, { record: RemoteRecord; snapshot: string }>()
  closed = false

  constructor(directory: string, config?: SourceBackend) {
    if (directory.length === 0) throw new Error('legend store directory must not be empty')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.mode = config === undefined ? 'local' : 'external'
    const domain =
      config === undefined
        ? 'local'
        : `${this.mode}-${createHash('sha256')
            .update(`${config.namespace}\0${this.mode}`)
            .digest('hex')
            .slice(0, 16)}`
    const { db, salt } = openLegendDatabase(join(directory, `legend-${domain}.sqlite`))
    if (config !== undefined) {
      writeTransaction(db, (inner) => {
        ensureFactClaims(inner)
        ensureSourceProvenance(inner)
      })
    }
    this.db = db
    this.#salt = salt
    this.domain = config?.domain
    this.remoteName = config?.name ?? 'local'
    this.client = config?.client
    this.replay = new LegendReplay({
      db,
      activeSends: this.activeSends,
      write: <T>(work: (db: DatabaseSync) => T): T => this.write(work),
      remote: () => this.remote(),
      remoteScope: (ctx) => this.remoteScope(ctx),
    })
  }

  /** Invalidation counter: changes after any changed record or observed metadata. */
  get generation(): number {
    return readGeneration(this.db)
  }

  get snapshotKey(): string {
    return `${this.#salt}:${readGeneration(this.db, 'invalidation')}`
  }

  get mutation(): number {
    return readGeneration(this.db, 'mutation')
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

  deliveryPartition(ctx: LegendContext): string {
    return createHash('sha256')
      .update(JSON.stringify([this.#salt, ctx.space, ctx.binding]))
      .digest('hex')
  }

  remoteScope(ctx: LegendContext, beforeWrite?: () => void): RemoteScope {
    const domain = this.domain
    return {
      key: ctx.space,
      space: ctx.space,
      harness: ctx.harness ?? 'grimoire',
      match: ctx.match ?? 'any',
      ...(domain === undefined
        ? {}
        : { origin: originMarker(domain, ctx.nodeId), writer: domain.writer }),
      signal: ctx.signal,
      check: () => ctx.check(),
      verify: (signal) => ctx.verify(signal),
      ...(beforeWrite === undefined ? {} : { beforeWrite }),
    }
  }

  /**
   * Issue the revision for a new retained source. In a shared domain the
   * revision is durably attributed to the trusted writer and opaque origin
   * marker so later mutation claims can be fenced back to this exact owner.
   */
  issueRevision(ctx: LegendContext, sourceId: string): string {
    if (typeof sourceId !== 'string' || sourceId.length === 0) {
      throw new MemoryError('scope_invalid', 'memory source id must not be empty')
    }
    const revision = randomUUID()
    const domain = this.domain
    if (domain !== undefined) {
      const origin = originMarker(domain, ctx.nodeId)
      const proof = sourceProof(domain, {
        space: ctx.space,
        id: sourceId,
        origin,
        writer: domain.writer,
        revision,
      })
      this.write((db) => {
        saveSourceProvenance(db, ctx.space, {
          id: sourceId,
          revision,
          origin,
          writer: domain.writer,
          proof,
        })
      })
    }
    return revision
  }

  /** Locally verified provenance for a source revision admitted or issued here. */
  sourceProvenance(space: string, source: SourceVersion): SourceProvenance | undefined {
    return readSourceProvenance(this.db, space, source.id, source.revision)
  }

  /**
   * Whether the current trusted origin marker and writer own every source.
   * Native historical documents are readable but have no managed writer.
   */
  canMutate(ctx: LegendContext, sources: readonly SourceVersion[]): boolean {
    const domain = this.domain
    if (
      !sources.length ||
      sources.some(
        (source) =>
          source.externalDocument !== undefined ||
          (source.space !== undefined && source.space !== ctx.space),
      )
    )
      return false
    if (domain === undefined) return true
    const origin = originMarker(domain, ctx.nodeId)
    return sources.every((source) => {
      const stored = readSourceProvenance(this.db, ctx.space, source.id, source.revision)
      if (stored === undefined) return false
      if (stored.origin !== origin || stored.writer !== domain.writer) return false
      if (source.origin !== undefined && source.origin !== stored.origin) return false
      if (source.writer !== undefined && source.writer !== stored.writer) return false
      if (source.proof !== undefined && source.proof !== stored.proof) return false
      return verifySourceVersion(domain, ctx.space, {
        id: source.id,
        revision: source.revision,
        origin: stored.origin,
        writer: stored.writer,
        proof: stored.proof,
      })
    })
  }

  /** Fail closed when a mutation would cross a verified source owner. */
  assertMutationOwner(ctx: LegendContext, sources: readonly SourceVersion[]): void {
    if (this.canMutate(ctx, sources)) return
    throw new MemoryError(
      'precondition_failed',
      'memory source belongs to another writer or is not verified for this origin',
      { reason: 'not_owner' },
    )
  }

  write<T>(work: (db: DatabaseSync) => T): T {
    if (this.closed) throw new Error('legend store is closed')
    return writeTransaction(this.db, work)
  }
}
