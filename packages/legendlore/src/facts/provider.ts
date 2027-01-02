import { removeMemory } from '#legendlore/facts/delete'
import { edit } from '#legendlore/facts/edit'
import { forget } from '#legendlore/facts/forget'
import { FactReads } from '#legendlore/facts/reads'
import { retain } from '#legendlore/facts/retain'

import type { MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryResult } from '#legendlore/common/memory'
import type { Action, MemoryProvider, ProviderRecall } from '#legendlore/common/provider'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export class FactProvider implements MemoryProvider {
  readonly ledger: Ledger
  readonly #reads: FactReads

  constructor(ledger: Ledger, options?: { recallCacheMs?: number; mentalModelsCacheMs?: number }) {
    this.ledger = ledger
    this.#reads = new FactReads(
      ledger,
      options?.recallCacheMs ?? 30_000,
      options?.mentalModelsCacheMs ?? 600_000,
    )
  }

  close(): void {
    this.#reads.close()
  }

  recall(
    ctx: LegendContext,
    query: string | undefined,
    limit: number,
    options: Action<'recall'>,
  ): Promise<ProviderRecall> {
    return this.#reads.recall(ctx, query, limit, options)
  }

  retain(ctx: LegendContext, request: Action<'retain'>): Promise<MemoryResult> {
    return retain(this.ledger, ctx, request)
  }

  edit(ctx: LegendContext, request: Action<'memory_edit'>): Promise<MemoryResult> {
    return edit(this.ledger, ctx, request)
  }

  forget(ctx: LegendContext, request: Action<'forget'>): Promise<MemoryResult> {
    return forget(this.ledger, ctx, request)
  }

  delete(
    ctx: LegendContext,
    request: Action<'memory_delete'>,
    delivery?: MemoryDelivery,
  ): Promise<MemoryResult> {
    return removeMemory(this.ledger, ctx, request, delivery)
  }
}
