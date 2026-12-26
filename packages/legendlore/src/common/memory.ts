import type { LegendContext } from '#legendlore/common/types'

export type MemoryRequest =
  | { action: 'recall'; query?: string; limit?: number; receipt?: string; automatic?: boolean }
  | { action: 'retain'; text: string }
  | { action: 'memory_edit'; id: string; revision: string; text: string }
  | { action: 'forget'; id: string; revision: string }
  | { action: 'memory_delete'; id: string; revision: string; scope: 'record' | 'source' }

export type MemoryItem = {
  id: string
  revision: string
  kind: 'record' | 'fact' | 'observation'
  text: string
  time: string
  sourceId?: string
  sourceRevision?: string
  differentEnvironment?: boolean
  actions: string[]
}

export type MemoryResult = {
  /** The provider ID, or 'fallback' when an eligible local copy was used. */
  source: string
  items?: MemoryItem[]
  id?: string
  revision?: string
  status?: string
  note?: string
}

/** One storage domain with one primary provider and optional original-text fallback. */
export interface MemoryService {
  readonly generation: number
  execute(ctx: LegendContext, request: MemoryRequest): Promise<MemoryResult>
  status(ctx: LegendContext, id: string, revision?: string): Promise<MemoryResult>
  current(space: string, item: MemoryItem): boolean
  close(): void
}
