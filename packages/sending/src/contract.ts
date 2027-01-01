import type { Pool } from 'pg'

export interface SendingJob {
  readonly id: string
  readonly partition: string
  readonly text: string
}

export type SendingState = 'pending' | 'active' | 'expired'
export type SendingRelease = 'released' | 'exhausted' | 'lost'

export interface SendingLease {
  readonly job: SendingJob
  /** Aborted when ownership or the processing deadline ends. Not proof of an unsent job. */
  readonly signal: AbortSignal
  /** Delete the payload after the caller has durably recorded the business outcome. */
  ack(): Promise<boolean>
  /** Retry only if proven unsent. Deferring a preflight claim does not spend a retry. */
  releaseUnsent(mode?: 'defer'): Promise<SendingRelease>
}

export interface Sending {
  /** False means this UUID is already retained in this partition, not that it was delivered. */
  enqueue(job: SendingJob): Promise<boolean>
  /** The partition is a stable opaque UTF-8 key, at most 512 bytes, not a binding. */
  take(partition: string): Promise<SendingLease | undefined>
  inspect(partition: string, id: string): Promise<SendingState | undefined>
  /** Requeue an abandoned lease only if durable business state proves it never sent. */
  recoverUnsent(partition: string, id: string): Promise<boolean>
  /** Cancel work not held by a live processing lease. Business cancellation is separate. */
  cancel(partition: string, id: string): Promise<boolean>
  /** Terminal handoff. Call with business admission closed and its receipts reconciled. */
  prepareSwitch(checkBusinessDrained: () => boolean | Promise<boolean>): Promise<void>
  stop(): Promise<void>
}

export type SendingBackend =
  | { readonly kind: 'pglite' }
  | {
      readonly kind: 'postgres'
      /** Stable non-secret database identity; unchanged by credential rotation. */
      readonly identity: string
      /** A revocable supplier aborts this before ending the pool. */
      readonly signal?: AbortSignal
      /** A fresh, dedicated pool with bounded connect/query times. Sending owns its lifetime. */
      openPool(): Pool | Promise<Pool>
    }

export interface SendingOptions {
  /** Stable private state directory. Both local ownership and the switch marker live here. */
  readonly directory: string
  /** A case-sensitive [A-Za-z0-9_-]{1,48} deployment namespace. */
  readonly deployment: string
  readonly backend: SendingBackend
}

const messages = {
  invalid: 'Invalid delivery queue input',
  in_use: 'The delivery queue already has an owner',
  unavailable: 'The delivery queue is unavailable; reconcile any unconfirmed operation',
  stopped: 'The delivery queue is not accepting operations',
  switch_blocked:
    'Reopen and drain the previous delivery backend and reconcile business receipts before switching',
} as const

export class SendingError extends Error {
  readonly code: keyof typeof messages

  constructor(code: keyof typeof messages) {
    super(messages[code])
    this.code = code
    this.name = 'SendingError'
  }
}

export function safeError(error: unknown): SendingError {
  return error instanceof SendingError ? error : new SendingError('unavailable')
}
