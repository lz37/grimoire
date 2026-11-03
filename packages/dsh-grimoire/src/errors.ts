/**
 * The one failure helper this plugin owns.
 *
 * The link's own failure type lives in the `sigil` SDK, which must run without
 * dsh and therefore throws an ordinary `Error` carrying the wire code. `fail()`
 * is the opposite direction: a condition this plugin decides locally — a bad
 * argument, an unusable node, a malformed answer — raised as the `HarnessError`
 * the dsh registry routes on. A failure a node reported is not re-raised here;
 * the registration boundary retags it (see `#src/tools/harness`).
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SigilFailureCode } from 'sigil'

/** A tool failure code: wire codes plus local resource-store failures. */
export type ToolFailureCode = SigilFailureCode | 'result_too_large'

/**
 * Raise one tool failure coded with the wire identifier for that condition.
 *
 * The registry reports a `HarnessError`'s code to the model and to routing
 * layers, which is why every tool failure — a bad argument, a wire error
 * re-raised, a malformed answer — carries the wire code rather than a private
 * one. A filesystem failure that has a native `FsError` code is raised as an
 * `FsError` instead, which is also a `HarnessError`.
 *
 * @param code - stable wire failure identifier.
 * @param message - model-facing detail; free-form and never parsed.
 * @returns never; the failure is thrown.
 */
export function fail(code: ToolFailureCode, message: string): never {
  throw new HarnessError(message, code)
}
