/**
 * The one windowing layer every read resource shares.
 *
 * Selector grammar, line numbering, byte caps and the native text envelope are
 * identical whether the bytes come from a file, a node description, a document,
 * or a metadata projection. Keeping them here is what lets the resource
 * adapters stay small and keeps their results comparable.
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import type {
  ReadLine,
  ReadPlanBase,
  ReadResultValue,
  ReadWindow,
  TextReadValue,
} from '#src/tools/read/types'

/** Lines returned when the model does not ask for a window. */
export const READ_DEFAULT_LIMIT = 2000

/** Largest window one call may request. */
export const READ_MAX_LIMIT = 2000

/** Largest selected output one call may return. */
export const READ_MAX_BYTES = 256 * 1024

/**
 * Validate one positive window bound the schema cannot express.
 * @param name - parameter name, used in the message.
 * @param value - the model-supplied number.
 * @returns the value when it is a positive safe integer with the documented cap.
 */
export function windowBound(name: 'offset' | 'limit', value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('bad_frame', `${name} must be a positive integer, not ${String(value)}`)
  }
  if (name === 'limit' && value > READ_MAX_LIMIT) {
    fail('bad_frame', `limit must be less than or equal to ${READ_MAX_LIMIT}`)
  }
  return value
}

/** One parsed `:selector` suffix, in the grammar every read view shares. */
export type LineSelector =
  | { readonly kind: 'whole' }
  | { readonly kind: 'single'; readonly line: number }
  | { readonly kind: 'range'; readonly start: number; readonly end: number }
  | { readonly kind: 'open'; readonly start: number }
  | { readonly kind: 'count'; readonly start: number; readonly lines: number }
  | { readonly kind: 'tail'; readonly lines: number }

/**
 * A positive decimal line or count.
 * @param text - one decimal group from a recognized selector form.
 * @returns the number, or undefined for empty input, zero, or overflow.
 */
function selectorCount(text: string): number | undefined {
  if (!/^\d+$/u.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

/**
 * Interpret a selector suffix that {@link parsePathSelector} already recognized.
 *
 * The splitter owns which suffixes are accepted; this owns what each accepted
 * form asks for. A descending range is normalized to ascending, and `:raw` and
 * a bare `:` keep the caller's own `offset`/`limit`.
 *
 * @param suffix - the raw suffix, including its leading colon.
 * @returns the parsed selector, or undefined for a suffix outside the grammar.
 */
export function parseLineSelector(suffix: string): LineSelector | undefined {
  const body = suffix.startsWith(':') ? suffix.slice(1) : undefined
  if (body === undefined || body.includes(':')) return undefined
  if (body.length === 0 || body === 'raw') return { kind: 'whole' }
  if (body.startsWith('-')) {
    const lines = selectorCount(body.slice(1))
    return lines === undefined ? undefined : { kind: 'tail', lines }
  }
  const separator = body.search(/[-+]/u)
  if (separator < 0) {
    const line = selectorCount(body)
    return line === undefined ? undefined : { kind: 'single', line }
  }
  const start = selectorCount(body.slice(0, separator))
  if (start === undefined) return undefined
  const rest = body.slice(separator + 1)
  if (body[separator] === '+') {
    const lines = selectorCount(rest)
    return lines === undefined ? undefined : { kind: 'count', start, lines }
  }
  if (rest.length === 0) return { kind: 'open', start }
  const end = selectorCount(rest)
  if (end === undefined) return undefined
  return { kind: 'range', start: Math.min(start, end), end: Math.max(start, end) }
}

/** Clamp one window to the same floor and hard line cap a node applies. */
function boundedWindow(offset: number, limit: number): { offset: number; limit: number } {
  return {
    offset: Math.max(1, offset),
    limit: Math.min(READ_MAX_LIMIT, Math.max(1, limit)),
  }
}

/**
 * The window one selector asks for.
 * @param selector - the parsed suffix.
 * @param totalLines - the text's line count, consulted only by `:-count`.
 * @param fallback - the request's own window, used by forms that name no range.
 * @returns the clamped window.
 */
function selectorWindow(
  selector: LineSelector,
  totalLines: number,
  fallback: { readonly offset: number; readonly limit: number },
): { offset: number; limit: number } {
  switch (selector.kind) {
    case 'whole':
      return fallback
    case 'single':
      return boundedWindow(selector.line, 1)
    case 'range':
      return boundedWindow(selector.start, selector.end - selector.start + 1)
    case 'open':
      return boundedWindow(selector.start, READ_MAX_LIMIT)
    case 'count':
      return boundedWindow(selector.start, selector.lines)
    case 'tail': {
      // A tail larger than the cap can only return the last `cap` lines anyway.
      const lines = Math.min(selector.lines, READ_MAX_LIMIT)
      return boundedWindow(Math.max(0, totalLines - lines) + 1, lines)
    }
  }
}

/** Split text into the lines a file read would report, trimming CR of CRLF. */
export function textLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/**
 * Apply this side's window and byte caps to a line window.
 *
 * The node enforces the same caps, so this only ever guards against a producer
 * that does not: it can shrink a window, never grow one, and an empty result
 * stays empty instead of inventing a line.
 *
 * @param value - the window before the local cap.
 * @param limit - the largest line count this call may return.
 * @returns the capped value.
 */
export function capWindow<Value extends ReadWindow>(value: Value, limit: number): Value {
  const kept: ReadLine[] = []
  let bytes = 0
  for (const line of value.lines) {
    if (kept.length >= limit) break
    // The same per-line accounting the footer's classification relies on: the
    // UTF-8 bytes of the text plus the newline that joins it to the next line.
    const size = Buffer.byteLength(line.text, 'utf8') + 1
    if (bytes + size > READ_MAX_BYTES) break
    bytes += size
    kept.push(line)
  }
  return kept.length === value.lines.length ? value : { ...value, lines: kept }
}

/**
 * Window one text body through the shared selector grammar.
 *
 * A local text resource has no literal-name candidate, so its selector applies
 * directly. The path in the result is the resource address without the suffix.
 *
 * @param plan - resource address plus requested window.
 * @param text - the complete resource text.
 * @param contentType - what the text is.
 * @returns the numbered window.
 * @throws HarnessError `path_invalid` for an impossible selector or offset.
 */
export function windowText<Plan extends ReadPlanBase>(
  plan: Plan,
  text: string,
  contentType: TextReadValue['content_type'],
): TextReadValue {
  const allLines = textLines(text)
  const selector: LineSelector | undefined =
    plan.selector === undefined ? { kind: 'whole' } : parseLineSelector(plan.selector)
  if (selector === undefined) {
    fail(
      'path_invalid',
      `read ${plan.uri}: ${JSON.stringify(plan.selector)} is not a line selector`,
    )
  }
  const window = selectorWindow(selector, allLines.length, {
    offset: plan.offset,
    limit: plan.limit,
  })
  // The same empty exception a node makes: line 1 of empty text is a readable
  // empty window, while any later line is out of range.
  if (window.offset > allLines.length && !(allLines.length === 0 && window.offset === 1)) {
    fail(
      'path_invalid',
      `offset ${window.offset} is out of range for ${plan.uri} (${allLines.length} lines)`,
    )
  }
  const lines = allLines
    .slice(window.offset - 1, window.offset - 1 + window.limit)
    .map((line, index) => ({ number: window.offset + index, text: line }))
  return capWindow(
    {
      path: plan.uri,
      offset: lines[0]?.number ?? window.offset,
      lines,
      totalLines: allLines.length,
      content_type: contentType,
    },
    window.limit,
  )
}

/**
 * Project a JSON value into stable, readable text.
 *
 * Keys are sorted so the same registry snapshot always produces the same
 * bytes, and the same line numbers, across reads. This is a projection, not a
 * wire format: the caller still has the typed value in the tool result.
 *
 * @param value - the typed registry or workspace value.
 * @returns canonical pretty JSON without a trailing newline.
 */
export function canonicalJsonText(value: JsonValue): string {
  return JSON.stringify(sortKeys(value), null, 2)
}

/** Recursively sort object keys; arrays keep their order. */
function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((entry) => sortKeys(entry))
  if (typeof value !== 'object' || value === null) return value
  const sorted: Record<string, JsonValue> = {}
  for (const key of Object.keys(value).toSorted()) {
    sorted[key] = sortKeys((value as Record<string, JsonValue>)[key])
  }
  return sorted
}

/** One window plus the reason it stops where it does. */
export interface ReadFrame {
  readonly window: ReadWindow
  /** Whether the 256 KiB selected-output budget, not the caller's window, ended this read. */
  readonly truncatedByBytes: boolean
}

/**
 * Classify why a returned window stops short of its resource.
 *
 * @param value - the capped result value.
 * @param limit - the largest line count this call asked for.
 * @param selected - whether a local selector chose the range.
 * @returns the window and the cap verdict.
 */
export function frameOf(value: ReadResultValue, limit: number, selected = false): ReadFrame {
  const window: ReadWindow = {
    path: value.path,
    offset: value.offset,
    lines: value.lines,
    totalLines: value.totalLines,
    ...(value.workspace === undefined ? {} : { workspace: value.workspace }),
  }
  const endLine = value.lines.at(-1)?.number ?? Math.max(0, value.offset - 1)
  if (endLine >= value.totalLines) return { window, truncatedByBytes: false }
  const truncatedByBytes =
    value.lines.length === 0 ||
    (!selected && (!('resolved_as' in value) || value.resolved_as === 'literal')
      ? value.lines.length < limit
      : false)
  return { window, truncatedByBytes }
}

/**
 * Render the model-facing text, byte-for-byte in the native `read` format.
 * @param frame - the window and why it stops where it does.
 * @param note - the association, provenance, or source note to append.
 * @returns the `<path>/<type>/<content>` envelope, plus the note when any.
 */
export function formatReadOutput(frame: ReadFrame, note: string): string {
  const { window: value, truncatedByBytes } = frame
  const endLine = value.lines.at(-1)?.number ?? Math.max(0, value.offset - 1)
  let footer: string
  if (truncatedByBytes) {
    footer = `(Output capped. Showing lines ${value.offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
  } else if (endLine < value.totalLines) {
    footer = `(Showing lines ${value.offset}-${endLine} of ${value.totalLines}. Use offset=${endLine + 1} to continue.)`
  } else {
    footer = `(End of file - total ${value.totalLines} lines)`
  }
  const body =
    value.lines.length > 0
      ? `${value.lines.map((line) => `${line.number}: ${line.text}`).join('\n')}\n\n${footer}`
      : footer
  return `<path>${value.path}</path>\n<type>file</type>\n<content>\n${body}\n</content>${note}`
}

/**
 * Narrow the persisted presentation metadata back into a read window.
 *
 * Replayed logs carry values this process did not write, so the same semantic
 * checks the native read card makes apply: a window that misnumbers or
 * overcounts lines declines to the generic card instead of rendering it.
 *
 * @param meta - opaque result metadata.
 * @returns the validated window, or undefined for absent, malformed, or impossible data.
 */
export function narrowWindow(meta: JsonValue | undefined): ReadWindow | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const { path, offset, lines, totalLines, workspace } = meta as Record<string, unknown>
  if (typeof path !== 'string' || typeof offset !== 'number' || typeof totalLines !== 'number') {
    return undefined
  }
  if (!Number.isSafeInteger(offset) || offset < 1) return undefined
  if (!Number.isSafeInteger(totalLines) || totalLines < 0) return undefined
  if (workspace !== undefined && typeof workspace !== 'string') return undefined
  if (!Array.isArray(lines)) return undefined
  const entries: unknown[] = lines
  const validated: ReadLine[] = []
  let previous = offset - 1
  for (const line of entries) {
    if (typeof line !== 'object' || line === null || Array.isArray(line)) return undefined
    const { number, text } = line as Record<string, unknown>
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return undefined
    if (typeof text !== 'string') return undefined
    if (number <= previous || number > totalLines) return undefined
    previous = number
    validated.push({ number, text })
  }
  return {
    path,
    offset,
    lines: validated,
    totalLines,
    ...(workspace === undefined ? {} : { workspace }),
  }
}

/**
 * Narrow one text resource value.
 *
 * A text resource never carries filesystem metadata, and its content type is
 * fixed by the adapter. A value that adds either is not one this adapter could
 * have produced.
 *
 * @param raw - the replayed value.
 * @param contentType - the adapter's fixed content type.
 * @returns the validated text value, or undefined.
 */
export function narrowText(
  raw: JsonValue,
  contentType: TextReadValue['content_type'],
): TextReadValue | undefined {
  const window = narrowWindow(raw)
  if (window === undefined || window.workspace !== undefined) return undefined
  const { version, resolved_as: resolvedAs, content_type: actual } = raw as Record<string, unknown>
  if (version !== undefined || resolvedAs !== undefined) return undefined
  if (actual !== contentType) return undefined
  return { ...window, content_type: contentType }
}
