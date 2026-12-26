import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'

import type { MutationOutcome } from '#legendlore/common/types'

export const MAX_SYNC_ATTEMPTS = 20
export const BASE_BACKOFF_MS = 1_000
export const MAX_BACKOFF_MS = 60_000

export function backoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10))
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent)
}

export function errorKindOf(error: unknown): ProviderError['kind'] | undefined {
  return error instanceof ProviderError ? error.kind : undefined
}

export function isAvailability(error: unknown): boolean {
  return error instanceof ProviderError && error.kind === 'unavailable'
}

export function translateError(error: unknown): MemoryError {
  if (error instanceof MemoryError) return error
  if (error instanceof ProviderError) {
    switch (error.kind) {
      case 'unavailable':
        return new MemoryError('upstream_error', 'memory service is unavailable', {
          reason: 'unavailable',
        })
      case 'unknown':
        return new MemoryError('upstream_error', 'memory service outcome is unknown', {
          reason: 'unknown',
        })
      case 'contract':
        return new MemoryError('upstream_error', 'memory service response violated its contract', {
          reason: 'contract',
        })
      case 'conflict':
        return new MemoryError('precondition_failed', 'memory service reported a conflict', {
          reason: 'conflict',
        })
      case 'not_found':
        return new MemoryError('gone', 'memory item was not found in memory service', {
          reason: 'not_found',
        })
      case 'rejected':
        return new MemoryError('upstream_error', 'memory service rejected the request', {
          reason: 'rejected',
        })
    }
  }
  return new MemoryError('upstream_error', 'memory service request failed', { reason: 'unknown' })
}

export type SubmitFailureCategory = 'unavailable' | 'unknown' | 'rejected'

export interface SubmitFailure {
  readonly category: SubmitFailureCategory
  readonly kind: string
}

export function classifySubmitFailure(error: unknown, aborted: boolean): SubmitFailure {
  const kind = errorKindOf(error)
  if (kind === 'unavailable') return { category: 'unavailable', kind }
  if (kind === 'unknown' || aborted || kind === undefined) {
    return { category: 'unknown', kind: kind ?? (aborted ? 'aborted' : 'error') }
  }
  return { category: 'rejected', kind }
}

export function classifyMutationError(error: unknown, aborted: boolean): MutationOutcome {
  const kind = errorKindOf(error)
  if (kind === 'unavailable') return { ok: false, state: 'pending', kind }
  if (kind === 'unknown' || kind === 'not_found' || kind === 'conflict' || aborted) {
    return { ok: false, state: 'verify', kind: kind ?? 'aborted' }
  }
  if (kind === 'rejected' || kind === 'contract') {
    return { ok: false, state: 'failed', kind }
  }
  return { ok: false, state: 'verify', kind: 'unknown' }
}
