import type { MemoryResult } from 'legendlore'

// Node timers treat delays above this bound as 1 ms.
export const MAX_TIMER_DELAY_MS = 2_147_483_647
export const DEFAULT_AUTO_RECALL_MS = 900

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isTimerDelay(value: unknown): value is number {
  return isPositiveSafeInteger(value) && value <= MAX_TIMER_DELAY_MS
}

export function isSpaceSelection(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry: unknown) => typeof entry === 'string' && entry.trim() !== '' && !entry.includes('\0'),
    )
  )
}

export type BridgeOp = BridgeRequest['op']

export interface BridgeRequestBase {
  readonly id: number
  readonly configPath: string
  readonly cwd: string
  /** True only for the host-confirmed main agent. */
  readonly root: boolean
  readonly spaces?: readonly string[]
  /** Per-call deadline in milliseconds; automatic recall uses the trusted config instead. */
  readonly timeoutMs?: number
}

export interface BridgeRecallRequest extends BridgeRequestBase {
  readonly op: 'recall'
  readonly query?: string
  readonly limit?: number
  readonly match?: 'any' | 'all'
  readonly automatic?: boolean
  readonly refresh?: boolean
  /** A previously delivered automatic snapshot to revalidate before searching. */
  readonly restore?: RecallSnapshot
}

/** The bridge's validity evidence for automatic recall. Not a credential. */
export interface RecallSnapshot {
  readonly snapshotKey: string
  readonly space: string
  readonly binding: string
}

interface BridgeValidateSnapshotRequest extends BridgeRequestBase {
  readonly op: 'validate_snapshot'
  readonly snapshot: RecallSnapshot
}

export interface BridgeRetainRequest extends BridgeRequestBase {
  readonly op: 'retain'
  readonly text: string
}

export interface BridgeEditRequest extends BridgeRequestBase {
  readonly op: 'memory_edit'
  readonly targetId: string
  readonly revision: string
  readonly text: string
}

export interface BridgeForgetRequest extends BridgeRequestBase {
  readonly op: 'forget'
  readonly targetId: string
  readonly revision: string
}

export interface BridgeDeleteRequest extends BridgeRequestBase {
  readonly op: 'memory_delete'
  readonly targetId: string
  readonly revision: string
  readonly target: 'record' | 'source'
}

export interface BridgeStatusRequest extends BridgeRequestBase {
  readonly op: 'status'
  readonly targetId: string
  readonly revision?: string
}

export type BridgeRequest =
  | BridgeRecallRequest
  | BridgeValidateSnapshotRequest
  | BridgeRetainRequest
  | BridgeEditRequest
  | BridgeForgetRequest
  | BridgeDeleteRequest
  | BridgeStatusRequest

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A tool call before the client assigns its request id and trusted config path. */
export type BridgeCallRequest = DistributiveOmit<BridgeRequest, 'id' | 'configPath'>

export interface BridgeResult {
  readonly space: string
  readonly result: MemoryResult
  /** Present when an automatic recall ran but the space was not configured. */
  readonly skipped?: boolean
  /** Present on automatic recall results; opaque local identity for restore validation. */
  readonly snapshotKey?: string
  readonly binding?: string
  /** True when a supplied automatic snapshot was revalidated without another search. */
  readonly reused?: boolean
}

export interface BridgeErrorPayload {
  readonly code: string
  readonly message: string
}

export type BridgeResponse =
  | { readonly id: number; readonly ok: true; readonly result: BridgeResult }
  | { readonly id: number; readonly ok: false; readonly error: BridgeErrorPayload }
  | { readonly id: null; readonly ok: false; readonly error: BridgeErrorPayload }

export interface BridgeEvent {
  readonly id: number
  readonly op: 'cancel' | 'shutdown'
}

export type BridgeInput = BridgeRequest | BridgeEvent

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isBridgeResponse(value: unknown): value is BridgeResponse {
  if (!isRecord(value)) return false
  if (value.id !== null && (typeof value.id !== 'number' || !Number.isSafeInteger(value.id))) {
    return false
  }
  if (value.ok === true) return 'result' in value && isBridgeResult(value.result)
  if (value.ok === false) {
    const error = value.error
    return (
      isRecord(error) &&
      typeof error.code === 'string' &&
      typeof error.message === 'string' &&
      error.code.length > 0
    )
  }
  return false
}

export function isBridgeResult(value: unknown): value is BridgeResult {
  return (
    isRecord(value) &&
    typeof value.space === 'string' &&
    isRecord(value.result) &&
    typeof value.result.source === 'string'
  )
}
