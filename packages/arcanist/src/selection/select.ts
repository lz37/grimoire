import { CoreError } from '#arcanist/domain/errors'

import type { ReadCapability } from '#arcanist/selection/capabilities'

/** One inclusive range in the selected logical sequence. */
export interface Span {
  readonly start: number
  readonly end: number
}

interface Selector {
  readonly pieces: readonly (Span | ((total: number) => Span | undefined))[]
  readonly raw: boolean
  readonly implicit: boolean
}

function unit(token: string): number | undefined {
  if (!/^[0-9]+$/.test(token)) return undefined
  const value = Number(token)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function piece(token: string): Span | ((total: number) => Span | undefined) {
  if (token.startsWith('-')) {
    const count = unit(token.slice(1))
    if (count === undefined) throw malformed(token)
    return (total) => ({
      start: Math.max(1, total - count + 1),
      end: total,
    })
  }
  const plus = token.indexOf('+')
  if (plus >= 0) {
    const start = unit(token.slice(0, plus))
    const count = unit(token.slice(plus + 1))
    if (start === undefined || count === undefined) throw malformed(token)
    return (total) => ({
      start,
      end: Math.min(total, start + count - 1),
    })
  }
  const dash = token.indexOf('-')
  if (dash >= 0) {
    const start = unit(token.slice(0, dash))
    const rest = token.slice(dash + 1)
    if (start === undefined) throw malformed(token)
    if (rest.length === 0) return (total) => ({ start, end: total })
    const end = unit(rest)
    if (end === undefined || start > end) throw malformed(token)
    return { start, end }
  }
  const line = unit(token)
  if (line === undefined) throw malformed(token)
  return { start: line, end: line }
}

function malformed(token: string): CoreError {
  return new CoreError('bad_frame', `invalid selector token: ${token}`, {
    reason: 'invalid_selector',
    field: 'selector',
    token,
  })
}

function defaultSpan(capability: ReadCapability): Span {
  const [start, end] = capability.defaultRange.split('-').map(Number)
  return { start, end }
}

/** Parse and validate one selector against its action capability. */
export function parseSelector(
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
): Selector {
  if (tokens === undefined || tokens.length === 0) {
    return { pieces: [defaultSpan(capability)], raw: false, implicit: true }
  }
  let raw = false
  let ranges = 0
  const parsed: Array<Span | ((total: number) => Span | undefined)> = []
  for (const token of tokens) {
    if (token === 'raw') {
      raw = true
      if (!capability.raw) {
        throw new CoreError(
          'bad_frame',
          `raw is not supported for ${capability.action}; use an item range`,
          {
            reason: 'selector_unsupported',
            field: 'selector',
            kind: 'raw',
            action: capability.action,
            accepted: ['range'],
          },
        )
      }
      continue
    }
    ranges += 1
    parsed.push(piece(token))
  }
  if (ranges > 1 && !capability.multipleRanges) {
    throw new CoreError('bad_frame', `${capability.action} accepts one range`, {
      reason: 'selector_unsupported',
      field: 'selector',
      kind: 'range',
      action: capability.action,
      accepted: ['range'],
    })
  }
  if (ranges === 0) parsed.push(defaultSpan(capability))
  return { pieces: parsed, raw, implicit: ranges === 0 }
}

/** Normalize selector ranges against a known total and merge overlaps. */
export function normalize(selector: Selector, total: number): Span[] {
  const spans = selector.pieces
    .map((entry) => (typeof entry === 'function' ? entry(total) : entry))
    .filter((span): span is Span => span !== undefined)
    .map((span) => ({
      start: Math.max(1, span.start),
      end: Math.min(total, span.end),
    }))
    .filter((span) => span.start <= span.end)
    .toSorted((left, right) => left.start - right.start)
  const merged: Span[] = []
  for (const span of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span.start <= last.end + 1) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) }
    } else {
      merged.push(span)
    }
  }
  return merged
}

/** What remains after the served spans, preserving `raw`. */
export function nextSelector(
  selector: Selector,
  total: number,
  served: readonly Span[],
): string[] | undefined {
  let rest = selector.implicit
    ? (() => {
        const start = served.reduce((last, span) => Math.max(last, span.end), 0) + 1
        return start <= total ? [{ start, end: total }] : []
      })()
    : normalize(selector, total)
  for (const used of served) {
    const kept: Span[] = []
    for (const span of rest) {
      if (used.end < span.start || used.start > span.end) {
        kept.push(span)
        continue
      }
      if (span.start < used.start) kept.push({ start: span.start, end: used.start - 1 })
      if (used.end < span.end) kept.push({ start: used.end + 1, end: span.end })
    }
    rest = kept
  }
  if (rest.length === 0) return undefined
  const tokens = rest.map((span) => `${span.start}-${span.end}`)
  if (selector.raw) tokens.push('raw')
  return tokens
}
