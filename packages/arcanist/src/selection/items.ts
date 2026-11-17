import { selectItems } from '#arcanist/selection/core'

import type { ReadCapability } from '#arcanist/selection/capabilities'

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
  const page = selectItems(items.length, tokens, capability)
  const selected: T[] = []
  for (const [start, end] of page.spans) selected.push(...items.slice(start - 1, end))
  return {
    items: selected,
    total: page.total,
    truncated: page.truncated,
    ...(page.nextSelector === undefined ? {} : { nextSelector: page.nextSelector }),
  }
}
