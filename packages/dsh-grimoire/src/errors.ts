/**
 * The one failure type the link internals throw.
 *
 * Its `code` is drawn from the frozen wire error table, so a failure raised
 * while talking to a node reaches the model with the same identifier weaved
 * would have reported for it — no private vocabulary to translate.
 */
import type { ErrorCode } from './protocol.gen.js'

/** Failure identifiers the link, the pending table, and the `res` tool produce. */
export type SigilFailureCode = Extract<
  ErrorCode,
  'timeout' | 'node_offline' | 'upstream_error' | 'cancelled'
>

/** Internal failure carrying a wire-stable code. */
export class SigilError extends Error {
  readonly code: SigilFailureCode

  /**
   * @param code - wire-stable failure identifier.
   * @param message - human-readable detail; free-form and never parsed.
   * @param options - optional underlying cause, including a node's wire error.
   */
  constructor(code: SigilFailureCode, message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SigilError'
    this.code = code
  }
}

/** Whether the value is a {@link SigilError}. */
export function isSigilError(value: unknown): value is SigilError {
  return value instanceof SigilError
}

/** One message for a log line, from a thrown value of any shape. */
export function describeError(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}
