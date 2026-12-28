import type {
  RecallWithContext,
  RemoteContext,
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceVersion,
} from '#legendlore/common/remote'

/**
 * What one verified memory call may carry.
 *
 * `space` is the caller's opaque private logical space token. It is never sent to
 * an external provider or rendered to a model; the store derives a partition
 * key and keys every durable row by space. `binding` is the caller's opaque
 * physical binding captured with the call: a queued resubmission or cleanup only
 * replays while the caller still proves the same binding.
 *
 * `canWrite` is the caller's authorization decision. The store never
 * derives it from a request, a space name or a session: reads work for every
 * verified caller, while every mutation and every background replay requires
 * `canWrite` plus fresh verification.
 *
 * `verify` re-proves the current caller, binding and space at a trust boundary;
 * `check` is the synchronous final check just before side effects. `nodeId` is a
 * private source-environment marker compared only to flag other-environment
 * records, never returned or sent to a provider.
 */
export type LegendContext = {
  space: string
  binding: string
  canWrite: boolean
  nodeId?: string
  signal: AbortSignal
  /** An earlier deadline for optional automatic synthesis, never for ordinary recall. */
  enhancementSignal?: AbortSignal
  check: () => void
  verify: (signal?: AbortSignal) => Promise<void>
}

/** The store deployment mode. */
export type LegendMode = 'local' | 'dual' | 'external'

/** Durable submission state of one local record or external source. */
export const REMOTE_STATUSES = [
  'local',
  'pending',
  'sending',
  'accepted',
  'processing',
  'ready',
  'no_facts',
  'unknown',
  'failed',
] as const
export type LegendRemoteStatus = (typeof REMOTE_STATUSES)[number]

/** One remote mutation outcome after availability/contract classification. */
export interface MutationOutcome {
  readonly ok: boolean
  readonly state: 'pending' | 'verify' | 'unknown' | 'failed'
  readonly kind: string
}

/** Remote operations only. The store decides when to use local originals. */
export interface RemoteMemory {
  recall(
    scope: RemoteScope,
    query: string | undefined,
    limit: number,
    accept?: (record: RemoteRecord) => boolean,
  ): Promise<RemoteRecord[]>
  recallWithContext?(
    scope: RemoteScope,
    request: RecallWithContext,
  ): Promise<{ records: RemoteRecord[]; context?: RemoteContext[] }>
  retain(
    scope: RemoteScope,
    source: SourceVersion,
    text: string,
    operationId: string,
  ): Promise<{ operationId: string }>
  status(
    scope: RemoteScope,
    source: SourceVersion,
    operationId?: string,
  ): Promise<'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown'>
  edit(scope: RemoteScope, item: RemoteReference, text: string): Promise<void>
  forget(scope: RemoteScope, item: RemoteReference): Promise<void>
  isForgotten(scope: RemoteScope, item: RemoteReference): Promise<boolean>
  deleteRecord(scope: RemoteScope, item: RemoteReference): Promise<void>
  deleteSource(scope: RemoteScope, source: SourceVersion): Promise<void>
}
