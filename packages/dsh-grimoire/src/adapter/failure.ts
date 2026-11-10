/**
 * The failure crossing: what the core throws becomes what dsh routes on.
 *
 * The core runs without dsh, so its failures are ordinary `Error`s carrying a
 * wire-stable `code` and a structured `data` body. dsh routes on the `code` of a
 * `HarnessError` and renders only that error's `message`, so both must be written
 * here — the code verbatim into the error, and enough of the failure into the text
 * that a model can act on it.
 *
 * The repair sentence is the core's, not this side's: `adviceFor` is a table keyed
 * by failure code, so a family that knows its own sentence adds a row instead of
 * teaching this function its name.
 *
 * Every other thrown value passes through untouched: the ports already raise
 * `HarnessError` or `SigilError` for what they decide, and the registration
 * boundary retags the latter.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { adviceFor, CoreError } from 'arcanist'

/**
 * Retag one core failure as the dsh failure the registry routes on.
 * @param error - whatever the call threw.
 * @returns the dsh failure, or the original value when somebody else owns it.
 */
export function asHarnessError(error: unknown): unknown {
  if (!(error instanceof CoreError)) return error
  const retry = adviceFor(error)
  const detail =
    retry !== undefined || error.data === undefined ? '' : ` (${JSON.stringify(error.data)})`
  const advice = retry === undefined ? '' : `\n${retry.render()}`
  // The code is part of the model-facing text, not only of the error object: the
  // workflow section tells the model how to repair `node_required`,
  // `ws_ambiguous` and `ws_unknown`, and a result that spelled none of them would
  // make that guidance unusable. Node-reported failures already read this way.
  return new HarnessError(`${error.code}: ${error.message}${detail}${advice}`, error.code, {
    cause: error,
  })
}
