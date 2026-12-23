import type { ErrorCode } from '#sigil/protocol.gen'

/**
 * Failure identifiers this side can produce.
 *
 * Failures decided here use the small set the link owns — `timeout`,
 * `node_offline`, `cancelled`, `overloaded`. A failure a node reported is
 * re-raised with that node's own wire code, so `path_invalid` stays
 * `path_invalid` instead of collapsing into `upstream_error`: the model needs to
 * know which repair applies.
 */
export type SigilFailureCode = ErrorCode

/**
 * How far a failed call got before it failed, as decided by this side.
 *
 * `unsent` means no frame was written; `sent` means it was written and the
 * outcome is unknown (it may have been accepted); `answered` means the node
 * itself answered with a failure. Absent when this side cannot classify it.
 */
export type SigilDelivery = 'unsent' | 'sent' | 'answered'

/**
 * Internal failure carrying a wire-stable code.
 *
 * The one failure type the node link throws. Its `code` is drawn from the frozen
 * wire error table, so a failure raised while talking to a node reaches the
 * caller with the same identifier weaved would have reported for it — no private
 * vocabulary to translate.
 *
 * It is an ordinary `Error` carrying a `cause`, deliberately: the link must work
 * without the dsh runtime, and the host decides how a coded failure maps onto
 * its own error surface.
 */
export class SigilError extends Error {
  readonly code: SigilFailureCode
  /**
   * The node's structured `data` body, when it sent one. It is the machine-readable
   * half of a wire error: `precondition_failed` says WHICH guard failed only in
   * `data.reason`, and a missing path says so only in `data.reason` as well. Kept
   * opaque and never parsed here; a caller that needs the discriminator narrows it.
   */
  readonly data: unknown
  /**
   * Trusted delivery classification supplied by the link or hub that raised
   * this failure. Never derived from `data` or any other wire payload.
   */
  readonly delivery?: SigilDelivery

  /**
   * @param code - wire-stable failure identifier.
   * @param message - human-readable detail; free-form and never parsed.
   * @param options - optional underlying cause, node error body, and trusted delivery stage.
   */
  constructor(
    code: SigilFailureCode,
    message: string,
    options: {
      readonly cause?: unknown
      readonly data?: unknown
      readonly delivery?: SigilDelivery
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SigilError'
    this.code = code
    this.data = options.data
    this.delivery = options.delivery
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
