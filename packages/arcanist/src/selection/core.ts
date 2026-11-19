/**
 * The shared Rust core, reached through its generated WASM binding.
 *
 * The core owns selectors, line rendering, folding, continuation, and image grammar.
 * This module passes typed facts and capabilities through the WASM JSON boundary.
 */
import vfsCore from 'vfs-core-wasm'

import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'

import type { FsListEntry, JobInfo, ReadPage, ResultInfo, ResultListResult } from 'sigil'

import type { FailureCode, Json } from '#arcanist/domain/errors'
import type { ImageTransform, NodeInfo, WorkspaceSummary } from '#arcanist/ports/types'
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
  read_mcp_catalog: readMcpCatalogCore,
  read_mcp_resource: readMcpResourceCore,
  read_mcp_resources: readMcpResourcesCore,
  read_results: readResultsCore,
  select_items: selectItemsCore,
  validate_selector: validateSelectorCore,
} = vfsCore

/**
 * The catalog renderers the shared core publishes for host-owned listings.
 *
 * The generated binding is rebuilt by the Rust build, so this one narrowing is
 * where the agreed ABI is stated: each renderer takes one declared fact array
 * plus the tokens, and answers the page with the indices of the rows it served.
 */
interface CatalogCore {
  readonly read_global_entries: (inputJson: string) => string
  readonly read_node_catalog: (inputJson: string) => string
  readonly read_node_detail: (inputJson: string) => string
  readonly read_workspace_catalog: (inputJson: string) => string
}

const catalogCore = vfsCore as unknown as CatalogCore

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

/**
 * Read one page of the retained result catalogue.
 *
 * The document (one table row per result, sorted by id) and its page are the
 * shared renderer's, so this wrapper passes the rows and the tokens across and
 * returns the wire `ResultListResult` unchanged: a host store and a node store
 * show the same page for the same results, and `page.next_selector` is the only
 * continuation either side invents.
 */
export function readResultPage(
  results: readonly ResultInfo[],
  tokens: readonly string[] | undefined,
): ResultListResult {
  const capability = READ_CAPABILITIES['result.list']
  return invoke(capability, () =>
    readResultsCore(JSON.stringify({ results, tokens: tokens ?? [] })),
  )
}

/** The page fields the wire carries, however the core spelled the first one. */
interface PageFields {
  readonly text: string
  readonly lastLine: number
  readonly totalLines: number
  readonly truncated: boolean
  readonly nextSelector?: readonly string[]
}

/** One page as a laid-out document publishes it, in camelCase. */
interface CorePage extends PageFields {
  /** First line the page serves, already `1` for an empty source. */
  readonly firstLine: number
}

/**
 * One page in the spelling the wire carries, field for field.
 *
 * The core names the served first line in two places — `first_line` on a laid-out
 * document, `page_start` on the line driver's own page — so the caller passes the
 * one that is this page's address; every other field is copied verbatim.
 */
function wirePage(page: PageFields, firstLine: number): ReadPage {
  return {
    text: page.text,
    first_line: firstLine,
    last_line: page.lastLine,
    total_lines: page.totalLines,
    truncated: page.truncated,
    ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
  }
}

/**
 * Read one page of host-local text in the wire's own spelling.
 *
 * The line driver owns the page; this only renames the projection the WASM
 * binding publishes to the `ReadPage` the wire carries, so a host-local document
 * and a node's document answer the same page for the same bytes. `read_lines`
 * reports the source's first line and the page's own start separately, and the
 * wire's `first_line` is the page's — `1` when it served nothing.
 *
 * @param text - the complete document, already laid out.
 * @param tokens - the caller's selector; absent names the default window.
 * @param capability - the reading action this text is paged as.
 * @returns the page as the wire spells it.
 */
export function readLinePage(
  text: string,
  tokens: readonly string[] | undefined,
  capability: ReadCapability,
): ReadPage {
  const page = selectLines(text, tokens, capability)
  return wirePage(page, Math.max(1, page.pageStart))
}

/**
 * One host-owned listing page and the input rows it served.
 *
 * `indices` are zero-based positions in the caller's own fact array, in
 * document order: the renderer owns ordering, so a caller projects the rows the
 * page covered instead of re-sorting or re-paging them.
 */
export interface CatalogPage {
  readonly page: ReadPage
  readonly indices: readonly number[]
}

/**
 * Lay out the host's global-layer entries and read one page.
 *
 * Each entry arrives as its full virtual path — the name the document renders
 * and the field a caller copies — with its own size; a subdirectory listing
 * passes the same rows, never a relative rewrite.
 *
 * @throws CoreError carrying the selector error `global.list` would report.
 */
export function readGlobalEntries(
  entries: readonly FsListEntry[],
  tokens: readonly string[] | undefined,
): CatalogPage {
  const capability = READ_CAPABILITIES['global.list']
  return invoke(capability, () =>
    catalogCore.read_global_entries(JSON.stringify({ entries, tokens: tokens ?? [] })),
  )
}

/**
 * Lay out the node registry catalog and read one page.
 *
 * The registry row keeps its port spelling (`nodeId`, `agentsRoot`, …): the
 * renderer owns the document, not the fact names.
 *
 * @throws CoreError carrying the selector error `node.list` would report.
 */
export function readNodeCatalog(
  nodes: readonly NodeInfo[],
  tokens: readonly string[] | undefined,
): CatalogPage {
  const capability = READ_CAPABILITIES['node.list']
  return invoke(capability, () =>
    catalogCore.read_node_catalog(JSON.stringify({ nodes, tokens: tokens ?? [] })),
  )
}

/**
 * Lay out one node's whole identity document and read one page.
 *
 * Identity and description are one Markdown document, paged once: an absent
 * selector names the default window, and the page's own `next_selector` reads
 * the same document from where it stopped.
 *
 * @throws CoreError carrying the selector error `node.info` would report.
 */
export function readNodeDetail(node: NodeInfo, tokens: readonly string[] | undefined): ReadPage {
  const capability = READ_CAPABILITIES['node.info']
  return invoke(capability, () =>
    catalogCore.read_node_detail(JSON.stringify({ node, tokens: tokens ?? [] })),
  )
}

/**
 * Lay out the workspace catalog and read one page.
 *
 * The gathered facts are complete and unfiltered by the renderer; ordering and
 * the page window are its decision, and `indices` maps the served rows back.
 *
 * @throws CoreError carrying the selector error `workspace.list` would report.
 */
export function readWorkspaceCatalog(
  workspaces: readonly WorkspaceSummary[],
  tokens: readonly string[] | undefined,
): CatalogPage {
  const capability = READ_CAPABILITIES['workspace.list']
  return invoke(capability, () =>
    catalogCore.read_workspace_catalog(JSON.stringify({ workspaces, tokens: tokens ?? [] })),
  )
}

/** One tool a host runtime enumerated, as the catalog layout takes it. */
export interface McpToolFact {
  /** Tool name as the server's catalog spells it. */
  readonly name: string
  /** The server's own description, when it wrote one. */
  readonly description?: string
}

/** One server's enumerated catalog, in the order it listed its tools. */
export interface McpCatalogServerFact {
  readonly server: string
  readonly tools: readonly McpToolFact[]
}

/** A catalog page and the tool rows it covered, per input server. */
export interface McpCatalogPage {
  /** The one document every selected server's rows are laid out in. */
  readonly page: ReadPage
  /** Per input server, the zero-based tool indices the page covered. */
  readonly rows: readonly (readonly number[])[]
}

/** One resource or template a host runtime enumerated. */
export interface McpAddressFact {
  /** `uri` for a resource, `uriTemplate` for a template. */
  readonly address: string
  /** The upstream's own name for it, when it gave one. */
  readonly name?: string
  /** The declared media type, when one is declared. */
  readonly mime?: string
  /** The upstream's own description, when it wrote one. */
  readonly description?: string
}

/** One server's enumerated resources and templates, in upstream order. */
export interface McpListingServerFact {
  readonly server: string
  readonly resources: readonly McpAddressFact[]
  readonly templates: readonly McpAddressFact[]
  /** Why this server's listing could not be produced, when it could not. */
  readonly error?: string
}

/** A listing page and the rows it covered, per input server. */
export interface McpListingPage {
  readonly page: ReadPage
  /** Per input server, the zero-based resource indices the page covered. */
  readonly resources: readonly (readonly number[])[]
  /** Per input server, the zero-based template indices the page covered. */
  readonly templates: readonly (readonly number[])[]
}

/** One part of a resource answer, as the document layout takes it. */
export interface McpResourcePartFact {
  /** The media type the upstream declared, when it declared one. */
  readonly mime?: string
  /** Text the server authored; an empty string is a real part. */
  readonly text?: string
  /** Length of the base64 spelling of a payload this protocol does not carry. */
  readonly base64Chars?: number
}

/** A resource page, the parts that carried it, and the text they held. */
export interface McpResourcePage {
  readonly page: ReadPage
  /** Indices of the input parts the document carried, in response order. */
  readonly kept: readonly number[]
  /** Bytes of the authored text the server sent, across every text part. */
  readonly bytesSeen: number
}

/** One catalog page, laid out from the host's own enumeration. */
export function readMcpCatalog(
  servers: readonly McpCatalogServerFact[],
  tokens: readonly string[] | undefined,
): McpCatalogPage {
  const capability = READ_CAPABILITIES['mcp.list']
  const result = invoke<CorePage & { readonly rows: readonly (readonly number[])[] }>(
    capability,
    () =>
      readMcpCatalogCore(
        JSON.stringify({ servers, tokens: tokens ?? [], capability: capabilityInput(capability) }),
      ),
  )
  return { page: wirePage(result, result.firstLine), rows: result.rows }
}

/** One resource listing page, laid out from the host's own enumeration. */
export function readMcpResources(
  servers: readonly McpListingServerFact[],
  tokens: readonly string[] | undefined,
): McpListingPage {
  const capability = READ_CAPABILITIES['mcp.resources']
  const result = invoke<
    CorePage & {
      readonly resources: readonly (readonly number[])[]
      readonly templates: readonly (readonly number[])[]
    }
  >(capability, () =>
    readMcpResourcesCore(
      JSON.stringify({ servers, tokens: tokens ?? [], capability: capabilityInput(capability) }),
    ),
  )
  return {
    page: wirePage(result, result.firstLine),
    resources: result.resources,
    templates: result.templates,
  }
}

/** The one document a resource answer's parts spell, read as one page. */
export function readMcpResource(
  parts: readonly McpResourcePartFact[],
  tokens: readonly string[] | undefined,
): McpResourcePage {
  const capability = READ_CAPABILITIES['mcp.resource.text']
  const result = invoke<
    CorePage & {
      readonly kept: readonly number[]
      readonly bytesSeen: number
    }
  >(capability, () =>
    readMcpResourceCore(
      JSON.stringify({ parts, tokens: tokens ?? [], capability: capabilityInput(capability) }),
    ),
  )
  return {
    page: wirePage(result, result.firstLine),
    kept: result.kept,
    bytesSeen: result.bytesSeen,
  }
}
