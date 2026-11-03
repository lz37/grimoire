/**
 * The `:selector` suffix every readable `res://` resource shares, split off a
 * path without interpreting it.
 *
 * Every read view ends in the same grammar — `:raw`, `:`, `:N`, `:A-B`,
 * `:A-B,C-D`, `:A+count`, `:A-`, `:-count`, and the explicit `:img` image
 * mode. One parser is the only way the forms can mean the same thing whether
 * the bytes live in a file, a node description, or a cached result. The split
 * happens before any resource-specific parse, so a path that carries a
 * selector still resolves to the resource it names.
 *
 * What the selector NAMES is deliberately not computed here. A file may
 * literally be called `notes.txt:2-3`, and the contract says the literal path
 * is tried first with exactly the window the model requested; turning the
 * suffix into an `offset`/`limit` on this side would let that filename steal its
 * own file's window. So this module answers one question only: which recognized
 * suffix is at the end, and what path is left.
 *
 * A suffix in no recognized form stays in the path, because a guess about an
 * unknown suffix would corrupt a real name. A drive colon (`C:/work`) never
 * matches: the suffix pattern excludes any colon whose remainder contains a
 * slash.
 */

/** One path with its selector split off. */
export interface PathSelector {
  /** The path without the selector. */
  readonly path: string
  /** The raw suffix, including its leading colon. */
  readonly selector: string
}

/** A trailing colon whose remainder has no slash, so a drive colon never matches. */
const SELECTOR_SUFFIX = /:([^/:]*)$/u
const RAW = /^:raw$/u
const IMG = /^:img$/u
const OPEN = /^:$/u
const TAIL = /^:-(\d+)$/u
const ONE_LINE = /^:(\d+)$/u
const RANGE = /^:(\d+)-(\d+)$/u
const FROM = /^:(\d+)-$/u
const COUNT = /^:(\d+)\+(\d+)$/u
const RANGE_CHUNK = /^(\d+)(?:-(\d*)|\+(\d+))?$/u

/**
 * Whether one comma-separated chunk is a usable line span.
 *
 * A multi-range selector is `:N`, `:N-M`, `:N-`, or `:N+K` chunks separated by
 * commas. A tail (`:-N`) is deliberately excluded: it depends on the source's
 * total line count, which is not known until the resource is loaded.
 *
 * @param chunk - one chunk without its leading colon or comma.
 * @returns whether every number is a positive safe integer.
 */
function isRangeChunk(chunk: string): boolean {
  const match = RANGE_CHUNK.exec(chunk)
  if (match === null) return false
  const start = Number(match[1])
  if (!Number.isSafeInteger(start) || start < 1) return false
  const end = match[2] === undefined || match[2] === '' ? undefined : Number(match[2])
  if (end !== undefined && (!Number.isSafeInteger(end) || end < 1)) return false
  const count = match[3] === undefined ? undefined : Number(match[3])
  return count === undefined || (Number.isSafeInteger(count) && count >= 1)
}

/**
 * Whether a suffix is a comma-separated list of line spans.
 * @param selector - the raw suffix, including its leading colon.
 * @returns whether every chunk is one of the supported span forms.
 */
function isRanges(selector: string): boolean {
  const body = selector.slice(1)
  if (!body.includes(',')) return false
  return body.split(',').every(isRangeChunk)
}

/**
 * Whether every decimal group in a recognized selector form is a usable number.
 * @param selector - a suffix already known to match one numeric form.
 * @returns whether each group is a safe integer of at least 1.
 */
function numbers(selector: string): boolean {
  const groups = selector
    .slice(1)
    .split(/[+-]/u)
    .filter((group) => group.length > 0)
  return groups.every((group) => {
    const parsed = Number(group)
    return Number.isSafeInteger(parsed) && parsed >= 1
  })
}

/**
 * Split a recognized `:selector` suffix off a path.
 *
 * Only the forms the contract documents are split: `:raw`, a bare `:`, a single
 * line, `:A-B`, `:A-B,C-D`, `:A+count`, `:A-`, `:-count`, and the explicit
 * `:img` image mode. A suffix that does not parse stays in the path, so the
 * resource reports it as the literal name it is.
 *
 * @param value - the path as the model wrote it.
 * @returns the split path and selector, or undefined when none was recognized.
 */
export function parsePathSelector(value: string): PathSelector | undefined {
  const match = SELECTOR_SUFFIX.exec(value)
  if (match === null) return undefined
  const path = value.slice(0, match.index)
  if (path.length === 0) return undefined
  const selector = match[0]
  if (RAW.test(selector) || OPEN.test(selector) || IMG.test(selector)) return { path, selector }
  if (isRanges(selector)) return { path, selector }
  // Every remaining form is digits in fixed positions; a zero is not a line or
  // a count, so the suffix falls through to the literal name it may be.
  const numeric =
    TAIL.test(selector) ||
    ONE_LINE.test(selector) ||
    FROM.test(selector) ||
    COUNT.test(selector) ||
    RANGE.test(selector)
  if (!numeric) return undefined
  return numbers(selector) ? { path, selector } : undefined
}
