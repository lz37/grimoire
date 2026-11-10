import type { Advisory } from '#arcanist/tools/advisory'
import type { Json } from '#arcanist/domain/errors'

/**
 * A tool failure that still carries what the model can do about it.
 *
 * The core cannot use the host's error type, and the host reports a failure's
 * code only for its own class, so the crossing keeps three things together: the
 * wire-stable `code`, the structured `data`, and the suggestions that belong to
 * this particular failure. A suggestion list is part of the failure, not of a
 * returned value, because a thrown call has no value to attach it to.
 *
 * Nothing here is optional sugar: a caller that drops `advisories` loses the
 * repair path, and one that drops `data` loses the candidates a message names.
 */
export class OutcomeError extends Error {
  /** The wire-stable code the caller routes on. */
  readonly code: string
  /** Structured supplement; never parsed out of the message. */
  readonly data: Json | undefined
  /** Suggestions for this failure, in `order`. */
  readonly advisories: readonly Advisory[]

  constructor(
    code: string,
    message: string,
    data: Json | undefined,
    advisories: readonly Advisory[],
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'OutcomeError'
    this.code = code
    this.data = data
    this.advisories = advisories
  }

  /**
   * The suggestions sorted for display.
   *
   * A copy, because a frozen list from a caller must not be sorted in place.
   */
  sortedAdvisories(): Advisory[] {
    return [...this.advisories].sort((left, right) => left.order - right.order)
  }

  /** The sentences the model reads after the message, one per suggestion. */
  advice(): string[] {
    return this.sortedAdvisories().map((advisory) => advisory.render())
  }
}
