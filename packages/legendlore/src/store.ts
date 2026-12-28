import { MemoryError } from '#legendlore/common/errors'
import { remoteRecordEligible } from '#legendlore/facts/recall'
import { assertWrite, requireText } from '#legendlore/ledger/mutation'
import { readReceipt } from '#legendlore/ledger/receipts'
import {
  decodeSources,
  findRecord,
  findRemoteItem,
  isItemInvalid,
  isSourceInvalid,
  ownsOriginal,
} from '#legendlore/ledger/sqlite'
import { submitRecord } from '#legendlore/ledger/submission'
import { isAvailability, translateError } from '#legendlore/ledger/transitions'

import type {
  MemoryContextItem,
  MemoryItem,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from '#legendlore/common/memory'
import type { Action, MemoryProvider, OriginalProvider } from '#legendlore/common/provider'
import type { RemoteContext } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export class LegendLore implements MemoryService {
  readonly #ledger: Ledger
  readonly #primary: MemoryProvider
  readonly #fallback?: OriginalProvider
  readonly #grounds = new WeakMap<
    MemoryContextItem,
    { space: string; proof: RemoteContext['proof'] }
  >()
  readonly requestTimeoutMs?: number

  constructor(primary: MemoryProvider, fallback?: OriginalProvider) {
    this.#ledger = primary.ledger
    this.#primary = primary
    this.#fallback = fallback
    if (primary.requestTimeoutMs !== undefined) this.requestTimeoutMs = primary.requestTimeoutMs
  }

  get generation(): number {
    return this.#ledger.generation
  }

  close(): void {
    this.#ledger.close()
  }

  status(ctx: LegendContext, id: string, revision?: string): Promise<MemoryResult> {
    return readReceipt(this.#ledger, ctx, id, revision)
  }

  /** Recheck suppression after parallel lookups, immediately before delivery. */
  current(space: string, item: MemoryItem): boolean {
    if (this.#ledger.closed || space.length === 0) return false
    if (item.kind === 'record') {
      const row = findRecord(this.#ledger.db, space, item.id)
      if (
        row === undefined ||
        row.state !== 'active' ||
        row.fallback !== 1 ||
        row.revision !== item.revision
      ) {
        return false
      }
      return !isSourceInvalid(this.#ledger.db, space, row.remote_doc_id)
    }
    if (isItemInvalid(this.#ledger.db, space, item.id, item.revision, [])) return false
    const row = findRemoteItem(this.#ledger.db, space, item.id)
    if (row === undefined || row.revision !== item.revision || row.kind !== item.kind) {
      return false
    }
    const sources = decodeSources(row.sources)
    if (sources.length === 0) return false
    if (sources.some((source) => isSourceInvalid(this.#ledger.db, space, source.id))) return false
    return true
  }

  currentContext(space: string, item: MemoryContextItem): boolean {
    const info = this.#grounds.get(item)
    return (
      !this.#ledger.closed &&
      info?.space === space &&
      info.proof.every((fact) => remoteRecordEligible(this.#ledger, space, fact))
    )
  }

  async execute(ctx: LegendContext, request: MemoryRequest): Promise<MemoryResult> {
    if (request.action === 'recall' && request.receipt !== undefined) {
      return this.status(ctx, request.receipt)
    }
    const ledger = this.#ledger
    if (ledger.closed) throw new Error('legend store is closed')
    if (typeof ctx.space !== 'string' || ctx.space.length === 0) {
      throw new MemoryError('scope_invalid', 'memory space is empty')
    }
    await ctx.verify()
    ctx.check()
    if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory operation was cancelled')
    if (request.action !== 'recall') assertWrite(ctx)
    if (
      ledger.client &&
      ctx.canWrite &&
      (request.action !== 'recall' ||
        (request.automatic !== true && this.#primary.recoverDuringRecall !== false))
    ) {
      void ledger.replay.recoverOne(ctx).catch(() => undefined)
    }
    if (request.action === 'recall') return this.#recall(ctx, request)
    if (request.action === 'retain' || request.action === 'memory_edit') {
      requireText(request.text, 'memory text')
    }
    if (request.action === 'retain') {
      if (!this.#fallback) return this.#primary.retain(ctx, request)
      const saved = this.#fallback.retain(ctx, request)
      return submitRecord(ledger, ctx, saved.id, saved.revision)
    }
    if (typeof request.id !== 'string' || !request.id.length) {
      throw new MemoryError('scope_invalid', 'memory object id must not be empty')
    }
    if (typeof request.revision !== 'string' || !request.revision.length) {
      throw new MemoryError('scope_invalid', 'memory revision must not be empty')
    }
    // A fact and its backing original have different credentials and effects.
    const original =
      this.#fallback && ownsOriginal(ledger.db, ctx.space, request.id) ? this.#fallback : undefined
    if (request.action === 'memory_edit') {
      if (!original) return this.#primary.edit(ctx, request)
      const saved = original.edit(ctx, request)
      return submitRecord(ledger, ctx, saved.id, saved.revision)
    }
    if (request.action === 'forget') return (original ?? this.#primary).forget(ctx, request)
    if (request.scope !== 'record' && request.scope !== 'source') {
      throw new MemoryError('scope_invalid', 'memory delete scope must be record or source')
    }
    if (!original) return this.#primary.delete(ctx, request)
    // Stage and claim in one turn; yielding here lets recovery take the caller's cleanup.
    const result = original.delete(ctx, request)
    if (!result.cleanup) return result
    const cleanup = await ledger.replay.deleteSource(ctx, result.cleanup)
    return {
      source: result.source,
      id: result.id,
      revision: result.revision,
      status: cleanup.status,
      note: result.source === 'local' ? `本地原文已清除；${cleanup.note}` : cleanup.note,
    }
  }

  async #recall(ctx: LegendContext, request: Action<'recall'>): Promise<MemoryResult> {
    const { query, limit = 10 } = request
    if (query !== undefined) requireText(query, 'memory recall query')
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new MemoryError('scope_invalid', 'memory recall limit must be between 1 and 100')
    }
    try {
      const enhance = request.automatic === true ? request.enhance : undefined
      const result = await this.#primary.recall(ctx, query, limit, enhance)
      const grounding = result.grounding
      if (grounding !== undefined) {
        delete result.grounding
        const context: MemoryContextItem[] = []
        for (const { kind, text, proof } of grounding) {
          if (proof.length === 0) continue
          const evidence = proof.map(({ id, revision }) => Object.freeze({ id, revision }))
          Object.freeze(evidence)
          const item: MemoryContextItem = Object.freeze({ kind, text, evidence })
          this.#grounds.set(item, { space: ctx.space, proof })
          if (this.currentContext(ctx.space, item)) context.push(item)
        }
        if (context.length > 0) {
          Object.freeze(context)
          result.context = context
        }
      }
      return result
    } catch (error) {
      if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory recall was cancelled')
      if (!this.#fallback || !isAvailability(error)) throw translateError(error)
    }
    // Remote I/O may have outlived the caller's binding. A fallback is a new read.
    await ctx.verify()
    ctx.check()
    if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory recall was cancelled')
    const result = await this.#fallback.recall(ctx, query, limit)
    result.source = 'fallback'
    return result
  }
}
