import type { MemoryContextItem, MemoryEnhancement } from '#legendlore/common/memory'

export interface RemoteScope {
  key: string
  signal: AbortSignal
  enhancementSignal?: AbortSignal
  check: () => void
  verify: (signal?: AbortSignal) => Promise<void>
  /** Synchronous durable claim check immediately before sending a mutation. */
  beforeWrite?: () => void
}

export type SourceVersion = { id: string; revision: string }
export interface RemoteRecord {
  id: string
  revision: string
  kind: 'fact' | 'observation'
  text: string
  time: string
  sources: SourceVersion[]
  /** Current, exact-scope source facts; carried only for observations. */
  proof?: SourceVersion[]
}
export type RemoteReference = Pick<RemoteRecord, 'id' | 'revision' | 'kind' | 'sources'>

export type RecallWithContext = {
  query: string | undefined
  limit: number
  enhance: MemoryEnhancement
  accept: (record: RemoteRecord) => boolean
}

export type RemoteContext = Pick<MemoryContextItem, 'kind' | 'text'> & {
  /** Complete current fact evidence, including the originating source revisions. */
  proof: readonly RemoteReference[]
}

type Fault = 'unavailable' | 'unknown' | 'contract' | 'rejected' | 'conflict' | 'not_found'

export class ProviderError extends Error {
  readonly kind: Fault

  constructor(kind: Fault, message: string) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
  }
}
