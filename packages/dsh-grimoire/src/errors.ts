/**
 * The one failure helper this plugin owns.
 *
 * The link's own failure type lives in the `sigil` SDK, which must run without
 * dsh and therefore throws an ordinary `Error` carrying the wire code. `fail()`
 * is the opposite direction: a condition this plugin decides locally — a bad
 * argument, an unusable node, a malformed answer — raised as the `HarnessError`
 * the dsh registry routes on. A failure a node reported is not re-raised here;
 * the registration boundary retags it (see `#dsh-grimoire/tools/harness`).
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { FailureCode } from 'arcanist'

/**
 * Raise one tool failure coded with the wire identifier for that condition.
 *
 * The registry routes on a `HarnessError`'s code but renders only its message, so
 * the code is also written into the text the model reads; which is why every tool failure — a bad argument, a wire error
 * re-raised, a malformed answer — carries the wire code rather than a private
 * one. A filesystem failure that has a native `FsError` code is raised as an
 * `FsError` instead, which is also a `HarnessError`.
 *
 * The code comes from the core's one vocabulary (`FailureCode`), so a name this
 * surface cannot raise is a type error here rather than a string that reaches a
 * model.
 * @param code - stable failure identifier.
 * @param message - model-facing detail; free-form and never parsed.
 * @returns never; the failure is thrown.
 */
export function fail(code: FailureCode, message: string): never {
  // The code is written into the text because that is the only half of a
  // `HarnessError` dsh renders: routing sees `code`, the model sees the message.
  throw new HarnessError(`${code}: ${message}`, code)
}
