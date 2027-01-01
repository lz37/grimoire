import { resultHistory } from '#arcanist/tools/history'

import type { Advisory } from '#arcanist/tools/advisory'
import type { ContentPart, ToolOutcome } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

/**
 * The one place a `Produced` becomes a `ToolOutcome`.
 *
 * Producers hand back a body and its following parts; this function orders them
 * into content, keeps the value untouched, and carries the suggestions the call
 * already produced — in the order it produced them — into the outcome.
 * A slice that later measures, folds, or replaces the body edits this function,
 * and every tool inherits the change without being rewritten.
 *
 * Identity, in the sense that matters to a caller: the value is the same
 * reference, an attachment part is the same part, and the body keeps its exact
 * bytes. Nothing here trims, reformats, or reorders text or advice.
 *
 * @param produced - what one tool call produced.
 * @returns the outcome the adapter validates and renders.
 */
export function project(produced: Produced): ToolOutcome {
  const content: ContentPart[] = []
  if (produced.text !== undefined) content.push({ type: 'text', text: produced.text })
  if (produced.parts !== undefined) content.push(...produced.parts)

  const advisories: Advisory[] = produced.advisories === undefined ? [] : [...produced.advisories]
  const history = resultHistory(produced)
  return {
    value: produced.value,
    ...(produced.execution === undefined ? {} : { execution: produced.execution }),
    ...(history === undefined ? {} : { history }),
    content,
    advisories,
    ...(produced.isError === undefined ? {} : { isError: produced.isError }),
  }
}
