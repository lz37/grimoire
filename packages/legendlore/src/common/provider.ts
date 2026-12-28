import type { MemoryEnhancement, MemoryRequest, MemoryResult } from '#legendlore/common/memory'
import type { RemoteContext, SourceVersion } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export type Action<K extends MemoryRequest['action']> = Extract<MemoryRequest, { action: K }>

/** A deletion may leave a durable source-cleanup intent for the coordinator. */
export type DeleteResult = MemoryResult & { cleanup?: SourceVersion }
export type Saved = MemoryResult & SourceVersion
export type ProviderRecall = MemoryResult & { grounding?: RemoteContext[] }

type Result<T = MemoryResult> = T | Promise<T>

/** One authorized space. Providers do not choose a fallback or call one another. */
export interface MemoryProvider {
  readonly ledger: Ledger
  readonly requestTimeoutMs?: number
  /** Whether a manual root recall may also resume a previously authorized write. */
  readonly recoverDuringRecall?: boolean
  recall(
    ctx: LegendContext,
    query: string | undefined,
    limit: number,
    enhance?: MemoryEnhancement,
  ): Result<ProviderRecall>
  retain(ctx: LegendContext, request: Action<'retain'>): Result
  edit(ctx: LegendContext, request: Action<'memory_edit'>): Result
  forget(ctx: LegendContext, request: Action<'forget'>): Result
  delete(ctx: LegendContext, request: Action<'memory_delete'>): Result
}

/** A durable original is committed synchronously before its submission can start. */
export interface OriginalProvider extends MemoryProvider {
  retain(ctx: LegendContext, request: Action<'retain'>): Saved
  edit(ctx: LegendContext, request: Action<'memory_edit'>): Saved
  delete(ctx: LegendContext, request: Action<'memory_delete'>): DeleteResult
}
