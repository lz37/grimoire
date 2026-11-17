import { CoreError } from 'arcanist'
/**
 * Item selection for one result listing, through the shared Rust `vfs-core`.
 *
 * A list selector is the same token grammar a file read takes (`1-5`, `3-`, `-4`,
 * several ranges), and the answer is the same two facts every paging surface
 * reports: the items this page serves, and the selector for what it left. Both
 * decisions belong to the core — this module never parses a token, never clamps a
 * range and never invents a continuation; it hands the tokens across and slices the
 * spans the core planned.
 */
import vfsCore from 'vfs-core-wasm'

import type { FailureCode, Json } from 'arcanist'

/**
 * The selector rules `result.list` declares.
 *
 * This mirrors the frozen `result.list` row of arcanist's `READ_CAPABILITIES`: an
 * item action, no `raw`, several ranges, and `300` items when the caller names no
 * selector. The capability is a declaration, not a rule — the core reads it and
 * decides what the tokens mean.
 */
const RESULT_LIST = {
  action: 'result.list',
  unit: 'item',
  raw: false,
  multipleRanges: true,
  defaultItems: 300,
} as const

/**
 * One item page, as the provider hands it to a listing DTO.
 *
 * `truncated` is the core's answer: the source stopped early, or the selector left
 * items unread. `nextSelector` is absent exactly when the selector served
 * everything it named.
 */
export interface ResultItemPage<T> {
  readonly items: readonly T[]
  readonly total: number
  readonly truncated: boolean
  readonly nextSelector?: readonly string[]
}

/** The one export this module calls, taken from the generated CommonJS binding. */
const { select_items: selectItems } = vfsCore

/** The failure object the core answers instead of a page. */
interface FailurePayload {
  readonly code?: unknown
  readonly message?: unknown
  readonly data?: unknown
}

/**
 * Project one core failure into the host's typed error.
 *
 * The core's `Err` is the JSON of the native `SelectorError::protocol` shape, so the
 * wire code, message and payload survive unchanged; anything that is not that JSON
 * leaves as `bad_frame` rather than as a bare string.
 */
function coreFailure(thrown: unknown): CoreError {
  const payload = thrown instanceof Error ? thrown.message : thrown
  if (typeof payload !== 'string') {
    return new CoreError('bad_frame', `vfs core failed: ${String(payload)}`)
  }
  let parsed: FailurePayload | undefined
  try {
    parsed = JSON.parse(payload) as FailurePayload
  } catch {
    return new CoreError('bad_frame', payload)
  }
  const code = typeof parsed.code === 'string' ? parsed.code : 'bad_frame'
  const message = typeof parsed.message === 'string' ? parsed.message : payload
  const data = parsed.data as Json | undefined
  return new CoreError(code as FailureCode, message, data)
}

/**
 * Apply one list selector to the results an agent holds.
 *
 * The spans come back 1-based and inclusive, already normalized, merged, sorted and
 * clamped by the core, so slicing in span order *is* the page: no range is
 * re-derived here, and an unusable token is refused by the core before anything is
 * sliced.
 *
 * @param items - the agent's results, oldest first, as the core listed them.
 * @param selector - the caller's tokens; absent names the core's default window.
 * @returns the served items, the source total, and the continuation.
 * @throws CoreError with the selector's own code (`invalid_selector`,
 *   `selector_unsupported`, …) when the core refuses a token.
 */
export function selectResultItems<T>(
  items: readonly T[],
  selector: readonly string[] | undefined,
): ResultItemPage<T> {
  let page: {
    readonly spans: readonly (readonly [number, number])[]
    readonly total: number
    readonly truncated: boolean
    readonly nextSelector?: readonly string[]
  }
  try {
    page = JSON.parse(
      selectItems(
        JSON.stringify({
          total: items.length,
          tokens: selector ?? [],
          capability: RESULT_LIST,
          sourceTruncated: false,
        }),
      ),
    ) as typeof page
  } catch (thrown) {
    throw coreFailure(thrown)
  }
  const selected: T[] = []
  for (const [start, end] of page.spans) selected.push(...items.slice(start - 1, end))
  return {
    items: selected,
    total: page.total,
    truncated: page.truncated,
    ...(page.nextSelector === undefined ? {} : { nextSelector: page.nextSelector }),
  }
}
