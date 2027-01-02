import { MemoryError } from '#legendlore/common/errors'
import { recordCapabilities } from '#legendlore/common/memory'
import { matchesSpace, memoryTags } from '#legendlore/common/spaces'
import { resumeDelivery, retainDurably } from '#legendlore/facts/delivery'
import { remoteRecordEligible } from '#legendlore/facts/recall'
import { isCachedObservationProofInvalid } from '#legendlore/ledger/fact-claims'
import { assertWrite, requireText } from '#legendlore/ledger/mutation'
import { readReceipt } from '#legendlore/ledger/receipts'
import { decodeSources, localRecordCurrent, recalledRemoteItem } from '#legendlore/ledger/sqlite'
import { translateError } from '#legendlore/ledger/transitions'

import type { MemoryDelivery } from '#legendlore/common/delivery'
import type {
  MemoryCapabilities,
  MemoryContextItem,
  MemoryItem,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from '#legendlore/common/memory'
import type { Action, MemoryProvider } from '#legendlore/common/provider'
import type { RemoteContext } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export class LegendLore implements MemoryService {
  readonly #ledger: Ledger
  readonly #primary: MemoryProvider
  readonly #delivery?: MemoryDelivery
  readonly #grounds = new WeakMap<
    MemoryContextItem,
    { space: string; proof: RemoteContext['proof'] }
  >()
  readonly capabilities: MemoryCapabilities
  readonly requestTimeoutMs?: number

  constructor(primary: MemoryProvider, delivery?: MemoryDelivery) {
    this.#ledger = primary.ledger
    this.#primary = primary
    this.capabilities = primary.capabilities ?? recordCapabilities
    this.#delivery = delivery
    if (primary.requestTimeoutMs !== undefined) this.requestTimeoutMs = primary.requestTimeoutMs
  }

  get generation(): number {
    return this.#ledger.generation
  }

  get snapshotKey(): string {
    return this.#ledger.snapshotKey
  }

  close(): void {
    this.#primary.close?.()
    this.#ledger.close()
  }

  async status(ctx: LegendContext, id: string, revision?: string): Promise<MemoryResult> {
    const receipt = await readReceipt(this.#ledger, ctx, id, revision)
    if (this.#delivery && ctx.canWrite) {
      return (await resumeDelivery(this.#ledger, this.#delivery, ctx, id)) ?? receipt
    }
    return receipt
  }

  /** Recheck suppression after parallel lookups, immediately before delivery. */
  current(space: string, item: MemoryItem): boolean {
    if (this.#ledger.closed || space.length === 0) return false
    if (item.kind === 'record') {
      if (this.#ledger.mode !== 'local' || item.revision === undefined) return false
      return localRecordCurrent(this.#ledger.db, space, item.id, item.revision)
    }
    const display = this.#ledger.displays.get(item)
    if (display) {
      const { record, snapshot } = display
      return (
        record.id === item.id &&
        record.kind === item.kind &&
        remoteRecordEligible(this.#ledger, space, record, 'any', snapshot !== this.snapshotKey)
      )
    }
    const row = recalledRemoteItem(this.#ledger.db, item.id)
    if (
      row === undefined ||
      row.revision !== item.revision ||
      row.kind !== item.kind ||
      !matchesSpace(space, memoryTags(row.space))
    ) {
      return false
    }
    const sources = decodeSources(row.sources)
    if (sources.length === 0) return false
    if (!remoteRecordEligible(this.#ledger, space, { ...row, sources })) return false
    return (
      row.kind !== 'observation' || !isCachedObservationProofInvalid(this.#ledger.db, row, space)
    )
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
      (request.action !== 'recall' || request.automatic !== true)
    ) {
      void ledger.replay.recoverOne(ctx).catch(() => undefined)
    }
    if (request.action === 'recall') return this.#recall(ctx, request)
    if (request.action === 'retain' || request.action === 'memory_edit') {
      requireText(request.text, 'memory text')
    }
    if (request.action === 'retain') {
      return this.#delivery
        ? retainDurably(ledger, this.#delivery, ctx, request.text)
        : this.#primary.retain(ctx, request)
    }
    if (typeof request.id !== 'string' || !request.id.length) {
      throw new MemoryError('scope_invalid', 'memory object id must not be empty')
    }
    if (typeof request.revision !== 'string' || !request.revision.length) {
      throw new MemoryError('scope_invalid', 'memory revision must not be empty')
    }
    if (request.action === 'memory_delete' && request.scope === 'source') {
      // Source deletion already owns a durable remote_ops receipt, including crash recovery.
      return this.#primary.delete(ctx, request, this.#delivery)
    }
    const saveReceipt = (status: string) => {
      if (ledger.mode === 'external')
        ledger.db
          .prepare(
            'INSERT OR REPLACE INTO fact_receipts (space,item_id,revision,status) VALUES (?,?,?,?)',
          )
          .run(ctx.space, request.id, request.revision, status)
    }
    try {
      const result =
        request.action === 'memory_edit'
          ? await this.#primary.edit(ctx, request)
          : request.action === 'forget'
            ? await this.#primary.forget(ctx, request)
            : request.scope === 'record'
              ? await this.#primary.delete(ctx, request, this.#delivery)
              : undefined
      if (!result)
        throw new MemoryError('scope_invalid', 'memory delete scope must be record or source')
      if (result.status) saveReceipt(result.status)
      return result
    } catch (error) {
      if (error instanceof MemoryError && error.data?.reason === 'conflict') saveReceipt('conflict')
      throw error
    }
  }

  async #recall(ctx: LegendContext, request: Action<'recall'>): Promise<MemoryResult> {
    const { query, limit = 10 } = request
    if (query !== undefined) requireText(query, 'memory recall query')
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new MemoryError('scope_invalid', 'memory recall limit must be a positive safe integer')
    }
    try {
      const scope = request.match === undefined ? ctx : { ...ctx, match: request.match }
      const result = await this.#primary.recall(scope, query, limit, request)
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
      await ctx.verify()
      ctx.check()
      if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory recall was cancelled')
      throw translateError(error)
    }
  }
}
