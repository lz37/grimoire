import { normalize, nextSelector, parseSelector } from '#arcanist/selection/select'

import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { Span } from '#arcanist/selection/select'

export interface ItemPage<T> {
  readonly items: readonly T[]
  readonly total: number
  readonly truncated: boolean
  readonly nextSelector?: readonly string[]
}

/** Apply one selector to a bounded host-local item list. */
export function readItems<T>(
  items: readonly T[],
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
): ItemPage<T> {
  const selector = parseSelector(tokens, capability)
  const spans = normalize(selector, items.length)
  const selected: T[] = []
  const served: Span[] = []
  for (const span of spans) {
    const start = span.start - 1
    const end = span.end
    selected.push(...items.slice(start, end))
    served.push(span)
  }
  const next = nextSelector(selector, items.length, served)
  return {
    items: selected,
    total: items.length,
    truncated: next !== undefined,
    ...(next === undefined ? {} : { nextSelector: next }),
  }
}
