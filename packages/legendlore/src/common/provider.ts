import type { MemoryDelivery } from '#legendlore/common/delivery'
import type {
  MemoryCapabilities,
  MemoryEnhancement,
  MemoryRequest,
  MemoryResult,
} from '#legendlore/common/memory'
import type { RemoteContext } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export type Action<K extends MemoryRequest['action']> = Extract<MemoryRequest, { action: K }>

export type ProviderRecall = MemoryResult & { grounding?: RemoteContext[] }

type Result<T = MemoryResult> = T | Promise<T>

/** One authorized selection. Providers do not call one another. */
export interface MemoryProvider {
  readonly ledger: Ledger
  readonly capabilities?: MemoryCapabilities
  readonly requestTimeoutMs?: number
  recall(
    ctx: LegendContext,
    query: string | undefined,
    limit: number,
    enhance?: MemoryEnhancement,
  ): Result<ProviderRecall>
  retain(ctx: LegendContext, request: Action<'retain'>): Result
  edit(ctx: LegendContext, request: Action<'memory_edit'>): Result
  forget(ctx: LegendContext, request: Action<'forget'>): Result
  delete(ctx: LegendContext, request: Action<'memory_delete'>, delivery?: MemoryDelivery): Result
}
