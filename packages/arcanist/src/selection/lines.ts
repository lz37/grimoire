import { normalize, nextSelector, parseSelector } from '#arcanist/selection/select'

import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { Span } from '#arcanist/selection/select'

export interface LinePage {
  readonly text: string
  readonly firstLine: number
  readonly lastLine: number
  readonly totalLines: number
  readonly nextSelector?: readonly string[]
  readonly truncated: boolean
}

function lineCount(text: string): number {
  if (text.length === 0) return 0
  const count = text.split('\n').length
  return text.endsWith('\n') ? count - 1 : count
}

function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (text.endsWith('\n')) lines.pop()
  return lines
}

function clipped(text: string, maxBytes: number): string {
  let bytes = 0
  let end = 0
  for (const character of text) {
    const width = Buffer.byteLength(character)
    if (bytes + width > maxBytes) break
    bytes += width
    end += character.length
  }
  return text.slice(0, end)
}

/**
 * Apply one selector to host-local text.
 *
 * The node owns folding for remote reads. This driver only numbers real lines
 * and applies the byte budget; a host-local global file is already capped at
 * 64 KiB, so it needs no second folding implementation.
 */
export function readLines(
  text: string,
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
  maxBytes = 64 * 1024,
): LinePage {
  const selector = parseSelector(tokens, capability)
  const lines = linesOf(text)
  const total = lineCount(text)
  const spans = normalize(selector, total)
  const served: Span[] = []
  const out: string[] = []
  let lastLine = 0
  let truncated = false
  let bytes = 0

  outer: for (const span of spans) {
    for (let line = span.start; line <= span.end; line += 1) {
      const rendered = selector.raw ? lines[line - 1] : `${line}:${lines[line - 1]}`
      const cost = Buffer.byteLength(rendered) + (out.length === 0 ? 0 : 1)
      if (out.length === 0 && cost > maxBytes) {
        served.push({ start: span.start, end: line })
        const next = nextSelector(selector, total, served)
        return {
          text: clipped(rendered, maxBytes),
          firstLine: total === 0 ? 0 : 1,
          lastLine: line,
          totalLines: total,
          ...(next === undefined ? {} : { nextSelector: next }),
          truncated: true,
        }
      }
      if (bytes + cost > maxBytes) {
        truncated = true
        if (lastLine >= span.start) served.push({ start: span.start, end: lastLine })
        break outer
      }
      out.push(rendered)
      bytes += cost
      lastLine = line
    }
    served.push(span)
  }

  const next = nextSelector(selector, total, served)
  return {
    text: out.join('\n'),
    firstLine: total === 0 ? 0 : 1,
    lastLine,
    totalLines: total,
    ...(next === undefined ? {} : { nextSelector: next }),
    truncated: truncated || next !== undefined,
  }
}
