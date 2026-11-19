/**
 * The shared Rust core, reached through its generated WASM binding.
 *
 * The core owns selectors, line rendering, folding, continuation, and image grammar.
 * This module passes typed facts and capabilities through the WASM JSON boundary.
 */
import vfsCore from 'vfs-core-wasm'

import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'

import type { JobInfo } from 'sigil'

import type { FailureCode, Json } from '#arcanist/domain/errors'
import type { ImageTransform } from '#arcanist/ports/types'
import type { ReadCapability } from '#arcanist/selection/capabilities'

/** The spans the core planned for one selector, and what it left unread. */
export interface ItemSelection {
  /** Inclusive, normalized, merged spans bounded by the item total. */
  readonly spans: readonly (readonly [start: number, end: number])[]
  readonly total: number
  readonly truncated: boolean
  readonly nextSelector?: readonly string[]
}

/** One page of real lines as the core produced it. */
export interface LineSelection {
  readonly text: string
  readonly firstLine: number
  readonly pageStart: number
  readonly lastLine: number
  readonly totalLines: number
  readonly nextSelector?: readonly string[]
  readonly truncated: boolean
}

interface JobRow {
  readonly target: string
  readonly node: string
  readonly job: JobInfo
}

interface JobFailure {
  readonly target: string
  readonly code: string
  readonly message: string
}

interface JobSelection extends LineSelection {
  readonly jobIndices: readonly number[]
}

/** The image decision the core made for one read selector. */
export interface ImageSelection {
  /** Whether this selector asks for an image rather than a text window. */
  readonly image: boolean
  /** The crop or scale the node applies; absent reads the file as it is. */
  readonly transform?: ImageTransform
}

/** The capability as the core reads it: counts, never a range string. */
interface CapabilityInput {
  readonly action: string
  readonly unit: ReadCapability['unit']
  readonly raw: boolean
  readonly multipleRanges: boolean
  readonly defaultItems: number
}

/** The failure object the core answers instead of a page. */
interface FailurePayload {
  readonly code?: unknown
  readonly message?: unknown
  readonly data?: unknown
}

/**
 * Entry points taken from the generated CommonJS default export.
 *
 * Only `module.exports` is dependable at import time, so the calls go through
 * these bindings instead of named imports.
 */
const {
  image_transform: imageTransformCore,
  parse_image_selector: parseImageSelectorCore,
  read_job_page: readJobPageCore,
  read_lines: readLinesCore,
  select_items: selectItemsCore,
  validate_selector: validateSelectorCore,
} = vfsCore

function capabilityInput(capability: ReadCapability): CapabilityInput {
  return {
    action: capability.action,
    unit: capability.unit,
    raw: capability.raw,
    multipleRanges: capability.multipleRanges,
    defaultItems: capability.defaultItems,
  }
}

/**
 * Project one core failure into the host's typed error.
 *
 * The core's `Err` is the JSON of the native `SelectorError::protocol` shape, so
 * the wire code, message and data survive intact; anything that is not that
 * JSON still leaves through `CoreError` instead of escaping as a bare string.
 */
function coreFailure(action: string, thrown: unknown): CoreError {
  const payload: unknown = thrown instanceof Error ? thrown.message : thrown
  if (typeof payload !== 'string') {
    return new CoreError('bad_frame', `selector core failed for ${action}`)
  }
  let parsed: FailurePayload | undefined
  try {
    parsed = JSON.parse(payload) as FailurePayload
  } catch {
    parsed = undefined
  }
  if (parsed === undefined || typeof parsed.message !== 'string') {
    return new CoreError('bad_frame', payload)
  }
  const code: FailureCode =
    typeof parsed.code === 'string' ? (parsed.code as FailureCode) : 'bad_frame'
  const data = parsed.data === undefined ? undefined : (parsed.data as Json)
  return data === undefined
    ? new CoreError(code, parsed.message)
    : new CoreError(code, parsed.message, data)
}

function invoke<T>(capability: ReadCapability, call: () => string): T {
  try {
    return JSON.parse(call()) as T
  } catch (error) {
    throw coreFailure(capability.action, error)
  }
}

/** Run one image call and project its failure, which names the fixed action. */
function invokeImage<T>(call: () => string): T {
  try {
    return JSON.parse(call()) as T
  } catch (error) {
    throw coreFailure('read.img', error)
  }
}

/**
 * Decide whether one read selector names an image, and which transform it carries.
 *
 * The token grammar is the core's: `img` reads the file's own bytes,
 * `img:rect=X,Y,W,H` crops zero-based display pixels, and `img:scale=R` resizes
 * while keeping the aspect ratio. One selector carries at most one image token,
 * and it excludes every text token.
 *
 * @throws CoreError `bad_frame` with `selector_unsupported` for `img_combined` or
 *   `img_conflict`, and `invalid_selector` for a malformed image token.
 */
export function parseImageSelector(tokens: readonly string[] | undefined): ImageSelection {
  return invokeImage(() => parseImageSelectorCore(JSON.stringify({ tokens })))
}

/**
 * The transform one image-mode read applies.
 *
 * Image mode is the read's own decision, so a text-only selector contradicts it
 * and is refused as `img_combined`. An absent or empty selector is a raw read.
 *
 * @throws CoreError as {@link parseImageSelector}, plus `img_combined` for a
 *   selector that names only text ranges.
 */
export function imageTransform(tokens: readonly string[] | undefined): ImageTransform | undefined {
  const transform = invokeImage<ImageTransform | null>(() =>
    imageTransformCore(JSON.stringify({ tokens })),
  )
  return transform ?? undefined
}

/** Parse one selector through the core; the core also owns the grammar. */
export function validateSelector(
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
): void {
  invoke(capability, () =>
    validateSelectorCore(JSON.stringify({ tokens, capability: capabilityInput(capability) })),
  )
}

/** Ask the core which item spans one selector means for a known total. */
export function selectItems(
  total: number,
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
  sourceTruncated = false,
): ItemSelection {
  return invoke(capability, () =>
    selectItemsCore(
      JSON.stringify({
        total,
        tokens,
        capability: capabilityInput(capability),
        sourceTruncated,
      }),
    ),
  )
}

/** Read one page of real lines from text the host already holds. */
export function selectLines(
  text: string,
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
): LineSelection {
  return invoke(capability, () =>
    readLinesCore(JSON.stringify({ text, tokens, capability: capabilityInput(capability) })),
  )
}

/** Render merged job facts and read a page in the document's line coordinates. */
export function readJobPage(
  rows: readonly JobRow[],
  failures: readonly JobFailure[],
  tokens: readonly string[] | undefined,
): JobSelection {
  const capability = READ_CAPABILITIES['job.list']
  return invoke(capability, () =>
    readJobPageCore(
      JSON.stringify({ rows, failures, tokens, capability: capabilityInput(capability) }),
    ),
  )
}
