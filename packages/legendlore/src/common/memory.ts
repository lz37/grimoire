import type { LegendContext } from '#legendlore/common/types'

export type MemoryEnhancement = 'reflect' | 'mental_models'

export interface MemoryCapabilities {
  readonly sourceDelete: boolean
}

export const recordCapabilities: MemoryCapabilities = { sourceDelete: false }

export type MemoryRequest =
  | {
      action: 'recall'
      query?: string
      match?: 'any' | 'all'
      limit?: number
      receipt?: string
      automatic?: boolean
      /** Reassemble automatic context after compaction, even with a warm cache. */
      refresh?: boolean
      /** Host-only and only honored for automatic recall. */
      enhance?: MemoryEnhancement
    }
  | { action: 'retain'; text: string }
  | { action: 'memory_edit'; id: string; revision: string; text: string }
  | { action: 'forget'; id: string; revision: string }
  | { action: 'memory_delete'; id: string; revision: string; scope: 'record' | 'source' }

export type MemoryItem = {
  id: string
  /** Ranked hits can be displayed without a current mutation reference. */
  revision?: string
  kind: 'record' | 'fact' | 'observation'
  text: string
  time?: string
  sourceId?: string
  sourceRevision?: string
  differentEnvironment?: boolean
  actions: string[]
}

/** Attributed background, not a stored item or a credential for any memory tool. */
export type MemoryContextItem = {
  readonly kind: 'reflect' | 'mental_model'
  readonly text: string
  readonly evidence: { readonly id: string; readonly revision: string }[]
}

export type MemoryResult = {
  /** The configured provider that handled this request. */
  source: string
  items?: MemoryItem[]
  context?: MemoryContextItem[]
  id?: string
  revision?: string
  status?: string
  note?: string
}

/** One storage domain with one searchable provider. */
export interface MemoryService {
  readonly capabilities: MemoryCapabilities
  readonly generation: number
  /** Host session discriminator; compare for equality, never use as a grant. */
  readonly snapshotKey: string
  /** An explicitly configured provider request deadline, if present. */
  readonly requestTimeoutMs?: number
  execute(ctx: LegendContext, request: MemoryRequest): Promise<MemoryResult>
  status(ctx: LegendContext, id: string, revision?: string): Promise<MemoryResult>
  current(space: string, item: MemoryItem): boolean
  currentContext(space: string, item: MemoryContextItem): boolean
  close(): void
}
