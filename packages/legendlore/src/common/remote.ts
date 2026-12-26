export interface RemoteScope {
  key: string
  signal: AbortSignal
  check: () => void
  verify: () => Promise<void>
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

type Fault = 'unavailable' | 'unknown' | 'contract' | 'rejected' | 'conflict' | 'not_found'

export class ProviderError extends Error {
  readonly kind: Fault

  constructor(kind: Fault, message: string) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
  }
}
