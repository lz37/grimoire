import { removeMemory } from '#legendlore/facts/delete'
import { edit } from '#legendlore/facts/edit'
import { forget } from '#legendlore/facts/forget'
import { recall } from '#legendlore/facts/recall'
import { retain } from '#legendlore/facts/retain'

import type { MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryEnhancement, MemoryResult } from '#legendlore/common/memory'
import type { Action, MemoryProvider, ProviderRecall } from '#legendlore/common/provider'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export class FactProvider implements MemoryProvider {
  readonly ledger: Ledger

  constructor(ledger: Ledger) {
    this.ledger = ledger
  }

  recall(
    ctx: LegendContext,
    query: string | undefined,
    limit: number,
    enhance?: MemoryEnhancement,
  ): Promise<ProviderRecall> {
    return recall(this.ledger, ctx, query, limit, enhance)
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
