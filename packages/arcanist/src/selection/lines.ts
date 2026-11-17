import { selectLines } from '#arcanist/selection/core'

import type { ReadCapability } from '#arcanist/selection/capabilities'

export interface LinePage {
  readonly text: string
  readonly firstLine: number
  readonly lastLine: number
  readonly totalLines: number
  readonly nextSelector?: readonly string[]
  readonly truncated: boolean
}

/**
 * Apply one selector to host-local text.
 *
 * The core owns line splitting, numbering, folding, the byte budget and the
 * continuation; the host only restores its own empty-source `firstLine`
 * projection. A node-side read is folded and paged by the same core.
 */
export function readLines(
  text: string,
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
  maxBytes = 64 * 1024,
): LinePage {
  const page = selectLines(text, tokens, capability, maxBytes)
  return {
    text: page.text,
    firstLine: Math.max(1, page.pageStart),
    lastLine: page.lastLine,
    totalLines: page.totalLines,
    ...(page.nextSelector === undefined ? {} : { nextSelector: page.nextSelector }),
    truncated: page.truncated,
  }
}
