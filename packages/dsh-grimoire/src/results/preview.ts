/** Number of leading lines a model reads before a result snapshot takes over. */
export const RESULT_PREVIEW_LINES = 300

/** Byte ceiling for the inline preview, so one huge JSON line cannot flood it. */
export const RESULT_PREVIEW_BYTES = 64 * 1024

/** Longest line a stored result exposes; the read window can serve it comfortably. */
export const RESULT_LINE_MAX_BYTES = 8 * 1024

/**
 * Split text into the line model the read view uses.
 *
 * A final newline terminates the last line rather than creating an empty one.
 * CRLF is preserved inside each line; the read view's own text splitter decides
 * what a line means when the snapshot is read back.
 *
 * @param text - complete text.
 * @returns every logical line, without a synthetic trailing empty line.
 */
function linesOf(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Truncate at the largest prefix that fits a UTF-8 byte budget.
 *
 * A binary search avoids re-measuring a large prefix on every removed code unit.
 * The final high-surrogate check keeps a cut from ending on half of a pair; the
 * remainder is preserved for the caller (or the next wrap chunk).
 *
 * @param text - complete text.
 * @param limit - maximum UTF-8 bytes.
 * @returns a prefix no longer than the budget, without a dangling high surrogate.
 */
function truncateBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  let low = 0
  let high = Math.min(text.length, limit)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, middle), 'utf8') <= limit) low = middle
    else high = middle - 1
  }
  const last = low === 0 ? 0 : text.charCodeAt(low - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? low - 1 : low)
}

/** UTF-8 width of one code point, with a lone surrogate counted as replacement. */
function codePointWidth(code: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  return 3
}

/** Split one overlong line into chunks the read window can carry. */
function splitLongLine(line: string): string[] {
  if (Buffer.byteLength(line, 'utf8') <= RESULT_LINE_MAX_BYTES) return [line]
  const chunks: string[] = []
  let start = 0
  let bytes = 0
  let index = 0
  while (index < line.length) {
    const code = line.charCodeAt(index)
    let width = codePointWidth(code)
    let step = 1
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < line.length) {
      const low = line.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        width = 4
        step = 2
      }
    }
    if (bytes + width > RESULT_LINE_MAX_BYTES && index > start) {
      chunks.push(line.slice(start, index))
      start = index
      bytes = 0
      continue
    }
    bytes += width
    index += step
  }
  if (start < line.length) chunks.push(line.slice(start))
  return chunks
}

/**
 * Make a result projection readable by the shared window.
 *
 * A shell line or a JSON string can exceed the read window's per-line byte cap.
 * Wrapping only those lines keeps every stored byte reachable through an ordinary
 * `res://result/<id>:N` selector. The system value is untouched; this is only the
 * model-facing text snapshot.
 *
 * @param text - complete model-facing text.
 * @returns text with overlong lines split at UTF-8 boundaries.
 */
export function prepareResultText(text: string): string {
  const trailing = text.endsWith('\n')
  const lines = text.split('\n')
  if (trailing) lines.pop()
  const wrapped = lines.flatMap(splitLongLine).join('\n')
  return trailing ? `${wrapped}\n` : wrapped
}

/**
 * Whether a projection needs a stored snapshot instead of inline text.
 * @param text - complete model-facing text.
 * @returns true when the preview cannot carry the line or byte budget.
 */
export function needsResult(text: string): boolean {
  return (
    linesOf(text).length > RESULT_PREVIEW_LINES ||
    Buffer.byteLength(text, 'utf8') > RESULT_PREVIEW_BYTES
  )
}

/**
 * Replace a long projection with a bounded preview and a copyable continuation.
 *
 * A byte cut inside a line is reported as a continuation at that same line, so
 * the model never loses the remainder or advances past text it was not shown.
 *
 * @param text - complete model-facing text.
 * @param uri - the `res://result/<id>` address that holds it.
 * @returns the first window plus the contracted footer.
 */
export function resultPreview(text: string, uri: string): string {
  const lines = linesOf(text)
  const total = lines.length
  if (total > RESULT_PREVIEW_LINES) {
    const shown = RESULT_PREVIEW_LINES
    const joined = lines.slice(0, shown).join('\n')
    const body = truncateBytes(joined, RESULT_PREVIEW_BYTES)
    const cut = body.length < joined.length
    const bodyLines = body.split('\n')
    const shownLines = cut ? bodyLines.length - (body.endsWith('\n') ? 1 : 0) : shown
    const nextStart = shownLines + (cut && !body.endsWith('\n') ? 0 : 1)
    const nextEnd = Math.min(total, nextStart + RESULT_PREVIEW_LINES - 1)
    return `${body}\n\nOutput truncated: showing lines 1-${shownLines} of ${total}.\nRead more: ${uri}:${nextStart}-${nextEnd}`
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  const body = truncateBytes(text, RESULT_PREVIEW_BYTES)
  return `${body}\n\nOutput truncated: showing the first ${RESULT_PREVIEW_BYTES} bytes of ${bytes}.\nRead more: ${uri}`
}
