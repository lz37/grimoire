import type { MemoryContextItem, MemoryEnhancement } from '#legendlore/common/memory'

function submillis(value: string): string {
  return (value.match(/\.\d{3}(\d+)/u)?.[1] ?? '').padEnd(3, '0')
}

/** Remote timestamps can retain microseconds that Date.parse truncates. */
export function newer(left: string, right: string): boolean {
  if (left === right) return false
  const delta = Date.parse(left) - Date.parse(right)
  if (delta !== 0) return delta > 0
  return submillis(left) > submillis(right)
}

export interface RemoteScope {
  key: string
  /** Complete semantic key for writes or selected tags for recall. */
  space?: string
  harness?: 'grimoire' | 'omp'
  match?: 'any' | 'all'
  automatic?: boolean
  manage?: boolean
  owns?: (source: SourceVersion) => boolean
  /** Dependency evidence only, including siblings not returned as hits. */
  observe?: (record: RemoteRecord) => void
  review?: RecallReview
  /** Trusted origin node marker for writes; empty when the caller is not node-bound. */
  origin?: string
  /** Writer identity that created the scope; mutations require the configured writer. */
  writer?: string
  signal: AbortSignal
  check: () => void
  verify: (signal?: AbortSignal) => Promise<void>
  /** Synchronous durable claim check immediately before sending a mutation. */
  beforeWrite?: () => void
}

export interface SourceProvenance {
  origin: string
  writer: string
  proof: string
}
export type SourceVersion = {
  space?: string
  /** Backing document of a supporting fact, for cross-selection invalidation only. */
  sourceId?: string
  id: string
  revision: string
  /** Native facts use the unit's own ID and revision, not a managed document revision. */
  externalDocument?: string
  /** Verified shared-domain provenance; absent in standalone mode and on unverified sources. */
  origin?: string
  writer?: string
  proof?: string
}
export interface RemoteRecord {
  /** Full semantic key; it can differ from the scope used to find the item. */
  space?: string
  id: string
  revision?: string
  kind: 'fact' | 'observation'
  text: string
  time?: string
  sources: SourceVersion[]
  /** Ranking or listing evidence that must never populate the mutation ledger. */
  displayOnly?: true
  externalDocument?: string
  managementIncomplete?: true
  /** Current, exact-scope source facts; carried only for observations. */
  proof?: SourceVersion[]
  /** Opaque references outside the scoped proof, never usable as facts or source credentials. */
  unresolvedFactIds?: readonly string[]
}
export type RemoteReference = Pick<RemoteRecord, 'space' | 'id' | 'kind' | 'sources'> & {
  revision: string
}

export type RecallReview = {
  records: readonly RemoteRecord[]
  disprove: (ids: readonly string[]) => void
}

export type RecallWithContext = {
  query: string | undefined
  limit: number
  enhance: MemoryEnhancement
  readers: Iterable<RemoteScope>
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
