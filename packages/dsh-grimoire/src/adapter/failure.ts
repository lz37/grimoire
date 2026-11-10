/**
 * The failure crossing: what the core throws becomes what dsh routes on.
 *
 * The core runs without dsh, so its failures are ordinary `Error`s carrying a
 * wire-stable `code` and a structured `data` body. dsh routes on the `code` of a
 * `HarnessError` and renders only that error's `message`, so both must be written
 * here — the code verbatim into the error, and enough of the failure into the text
 * that a model can act on it.
 *
 * Two core shapes cross here, and each keeps what it carried:
 *
 * - `CoreError` — a condition the core decided itself (a bad argument, an
 *   unusable node, an ambiguous workspace). Its `data` is small and is JSON in
 *   the message, exactly as it always was.
 * - `OutcomeError` — a failure that also knows what can be done about it. Its
 *   advice lines are rendered after the message, sorted by `order` on a copy,
 *   because the list it carries is readonly; its structured half stays reachable
 *   through `cause`, which is where a message has no room to be authoritative.
 *
 * Every other thrown value passes through untouched: the ports already raise
 * `HarnessError` or `SigilError` for what they decide, and the registration
 * boundary retags the latter.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { CoreError, OutcomeError, Partial, Retry, type Advisory, type ToolContext } from 'arcanist'

/**
 * The node one call means, by the core's own precedence.
 *
 * `resolveScope` reads an explicit `node` field first and the Agent's anchor
 * second, and a partial result can only be described as a `result` address whose
 * first field is that node. A failure is thrown after the call resolved its
 * scope, so this repeats the same rule rather than inventing another.
 * @param args - the arguments the failed call was given.
 * @param ctx - the context it ran on.
 * @returns the node alias, or `undefined` when the call named none.
 */
export function callNode(args: unknown, ctx: ToolContext): string | undefined {
  if (typeof args !== 'object' || args === null) return ctx.anchor.node
  if ('node' in args && typeof args.node === 'string' && args.node.length > 0) return args.node
  return ctx.anchor.node
}

/**
 * The page that turns a stored half-result into something readable.
 *
 * A node that loses a command mid-output still seals what it already received,
 * and names that result in `error.data.id` — the same `with_output` body that
 * carries the tails and facts. The node is not in that payload: it comes from the
 * call, because the link's identity is the only authority for which machine ran
 * the command. A failure that names no result id stored nothing, so it earns no
 * sentence rather than an address that would not resolve.
 *
 * The stop threshold is the one stored case that is not this sentence: output the
 * node ended on purpose is `Stopped`, which says how much it stopped at. Until
 * that family lands, a ceiling failure says nothing here rather than describing
 * itself as an incomplete stream.
 * @param error - the failure the core raised.
 * @param node - the node the call named.
 * @returns the advisory to append, or `undefined` when nothing was stored.
 */
function partialOf(error: OutcomeError, node: string | undefined): Partial | undefined {
  if (node === undefined) return undefined
  const data = error.data
  if (typeof data !== 'object' || data === null) return undefined
  if ('reason' in data && data.reason === 'output_too_large') return undefined
  if (!('id' in data)) return undefined
  const id = data.id
  if (typeof id !== 'string' || id.length === 0) return undefined
  return new Partial({ node, id })
}

/**
 * One failure's model-facing text.
 *
 * The code leads because the message is the only half of a `HarnessError` the
 * model sees, and the workflow section tells it how to repair a handful of codes
 * by name. Advice follows, one line each, in `order`; the list is copied before
 * sorting because a caller may hand over a frozen array.
 * @param error - the failure being crossed.
 * @param extra - advice this side adds, when the failure did not carry it.
 * @returns the message body.
 */
function failureMessage(error: OutcomeError, extra: readonly Advisory[]): string {
  const ordered = [...error.advisories, ...extra].sort((left, right) => left.order - right.order)
  return [`${error.code}: ${error.message}`, ...ordered.map((advisory) => advisory.render())].join(
    '\n',
  )
}

/**
 * Retag one core failure as the dsh failure the registry routes on.
 * @param error - whatever the call threw.
 * @param node - the node the failed call named, for the one address this side adds.
 * @returns the dsh failure, or the original value when somebody else owns it.
 */
export function asHarnessError(error: unknown, node: string | undefined): unknown {
  if (error instanceof OutcomeError) {
    // A failure that already carries a partial reading needs no second one: the
    // sentence would be printed twice for the same result.
    const carried = error.advisories.some((advisory) => advisory.kind === 'partial')
    const added = carried ? undefined : partialOf(error, node)
    return new HarnessError(failureMessage(error, added === undefined ? [] : [added]), error.code, {
      cause: error,
    })
  }
  if (!(error instanceof CoreError)) return error
  // `edit_ambiguous` counted its candidates in `data.matches`. The sentence says
  // what to change; the raw JSON would repeat the same count, so it is dropped
  // when the advice is present.
  const retry = retryOf(error)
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

/**
 * The retry advice a counted failure earns.
 *
 * Only `edit_ambiguous` carries a count today; anything else returns nothing
 * rather than a generic sentence that would not change the next call.
 * @param error - the core failure being crossed.
 * @returns the advice, or `undefined` when the failure named no candidates.
 */
function retryOf(error: CoreError): Retry | undefined {
  if (error.code !== 'edit_ambiguous') return undefined
  const data = error.data
  if (typeof data !== 'object' || data === null || !('matches' in data)) return undefined
  const matches = data.matches
  if (typeof matches !== 'number' || !Number.isSafeInteger(matches) || matches < 2) return undefined
  return new Retry('edit_ambiguous', matches)
}
