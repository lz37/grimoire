import { isRecord } from '#arcanist/domain/json'

import type { MemoryRole } from '#arcanist/memory/visibility'

/** A receipt for model-visible history, never a read or mutation grant. */
export interface MemorySnapshot {
  readonly agent: string
  readonly role: Exclude<MemoryRole, 'off'>
  readonly key: string
  readonly bindings: readonly (readonly [target: string, identity: string])[]
  /** Presentation only: a comparison marker is not a provider revision. */
  readonly dedup?: readonly (readonly [item: string, marker: string])[]
}

export interface MemoryStep {
  readonly taskId?: string
  readonly refresh?: true
  /** At least one eligible read failed; an empty successful lookup is not a failure. */
  readonly incomplete?: true
  readonly fragment?: { readonly text: string; readonly snapshot: MemorySnapshot }
  /** Finalize once the host knows whether this proposal belonged to a successful turn. */
  readonly settle: (accepted: boolean) => void
}

/** The host Session validates its envelope, not Grimoire's custom receipt. */
function isBinding(value: unknown): value is MemorySnapshot['bindings'][number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  )
}

export function isMemorySnapshot(value: unknown): value is MemorySnapshot {
  if (!isRecord(value)) return false
  const { agent, role, key, bindings, dedup } = value
  return (
    typeof agent === 'string' &&
    (role === 'writer' || role === 'reader') &&
    typeof key === 'string' &&
    Array.isArray(bindings) &&
    bindings.length > 0 &&
    bindings.every(isBinding) &&
    (dedup === undefined || (Array.isArray(dedup) && dedup.every(isBinding)))
  )
}
