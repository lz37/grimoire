import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { CoreError, READ_CAPABILITIES, readItems } from 'arcanist'
import { loadSchemaTs, SchemaTsError } from 'schema-ts'
import { DEFAULT_RESULT_BYTES } from 'sigil'
import vfsCore from 'vfs-core-wasm'

import { REASON_MCP_RELOAD_IN_PROGRESS } from '#dsh-grimoire/mcp/runtime'

import type { FailureCode, HostMcpCallOptions, Json } from 'arcanist'
import type { SchemaTs } from 'schema-ts'
import type {
  FactPart,
  FactPartKind,
  Facts,
  McpResourceContents,
  McpResourceResult,
  McpResult,
  McpServerResources,
  McpServerTools,
  McpSummary,
  McpToolSummary,
} from 'sigil'

import type {
  HostMcpRuntime,
  McpReloadOptions,
  McpReloadOutcome,
  McpTool,
} from '#dsh-grimoire/mcp/runtime'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

/**
 * The host plane's MCP adapter.
 *
 * The deployment's configured stdio servers answer all six flat MCP operations on
 * the `global` target through this port. `mcp_ls` and `mcp_tool_describe` are the
 * runtime's fresh catalog walk, paged by the shared item core; `mcp_res_ls` pages
 * the complete resource enumeration the runtime already walked; `mcp_res` pages a
 * resource's text through the shared line core and is therefore always static,
 * never a stored result; `mcp_reload` reconciles the trusted map's lifecycle; and
 * `mcp_tool_call`'s answer is bounded by the host's own result provider with
 * exactly the projection the node uses — text blocks folded into one body, one
 * block-boundary newline, non-text blocks named in `facts.parts` and never
 * inlined.
 *
 * Describe returns the exact catalog entry plus the schema-shaped input the shared
 * schema renderer takes; this adapter computes no TypeScript of its own.
 *
 * The runtime is started once per plugin instance; a per-call adapter awaits the
 * same promise, so one broken configuration fails every call with its own error
 * instead of being retried per call. A call whose output cannot be stored is
 * refused before it runs: executing it would produce bytes nobody can read back.
 */

/** One content block of an upstream answer, as the facts and the body see it. */
interface AnswerBlock {
  /** What `facts.parts` names this block as. */
  readonly kind: FactPartKind
  /** Media type the upstream declared, when it declared one. */
  readonly mime?: string
  /** Payload bytes: text bytes, decoded base64 bytes, or the serialized JSON. */
  readonly bytes: number
  /**
   * The body bytes this block contributes to the stored result.
   *
   * A block without them never enters the body — an image, an audio payload, an
   * embedded resource and a link are named in the facts and nowhere else.
   */
  readonly body?: Uint8Array
}

/** Options one host MCP adapter is built with. */
export interface HostMcpAdapterOptions {
  /** The runtime this deployment started once, or the promise of it. */
  readonly runtime: HostMcpRuntime | Promise<HostMcpRuntime>
  /** The host result provider an oversized answer is stored in. */
  readonly results?: HostResultProvider
  /**
   * Inline budget of one answer, and the default byte budget of one resource
   * page; defaults to the protocol's 50 KiB.
   */
  readonly inlineBytes?: number
}

/** The port this adapter answers; assignable to the core's neutral one. */
export interface HostMcpAdapter {
  list(server?: string, selector?: readonly string[]): Promise<readonly McpServerTools[]>
  /**
   * One server's resource page, paged by the shared item core.
   *
   * The runtime walked every upstream page, so this answer is one page of that
   * snapshot with the core's own `next_selector`; templates ride along only in
   * the batch that holds item 1, exactly as the node lists them.
   */
  resources(server: string, selector?: readonly string[]): Promise<readonly McpServerResources[]>
  /**
   * One resource's text page.
   *
   * Static: the answer is `McpResult` with no `id`, and its text is paged by the
   * shared line core with a real continuation. Nothing here ever produces a
   * stored result a caller could only open with `result`.
   */
  resource(
    server: string,
    uri: string,
    selector?: readonly string[],
    maxBytes?: number,
  ): Promise<McpResult>
  /**
   * One tool's exact catalog entry, plus the schema-shaped input a renderer needs.
   *
   * `tool` is the upstream object unchanged. `schema` is the same entry's
   * server/name/description/`input_schema`/`output_schema`, which is what the
   * shared schema renderer takes: this adapter deliberately computes no
   * TypeScript of its own.
   */
  describe(server: string, tool: string): Promise<HostMcpToolDescription>
  call(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: HostMcpCallOptions,
  ): Promise<McpResult>
  /**
   * Reconcile the trusted map for one server or every server.
   *
   * `timeout` bounds only this caller's wait; the accepted work continues and a
   * later caller joins it. Expiry is the runtime's `timeout` failure with
   * `data.reason = mcp_reload_in_progress` and, since this port is the `global`
   * target, `data.target = "global"`.
   */
  reload(
    server: string | undefined,
    options: HostMcpReloadOptions,
  ): Promise<readonly McpReloadOutcome[]>
}

/** The schema-shaped half of one tool description. */
export interface HostMcpToolSchema {
  /** Configured server name, which qualifies the rendered type. */
  readonly server: string
  /** Tool name as the catalog spells it. */
  readonly name: string
  /** The server's own description, when it wrote one. */
  readonly description?: string
  /** The tool's `inputSchema`; `{}` when the server omitted it. */
  readonly input_schema: Json
  /** The tool's `outputSchema`, when present. */
  readonly output_schema?: Json
}

/** One tool as `mcp_tool_describe` needs it on the `global` target. */
export interface HostMcpToolDescription {
  /** Configured server name. */
  readonly server: string
  /** The exact catalog entry, untouched. */
  readonly tool: Json
  /** The same entry as the shared schema renderer's input. */
  readonly schema: HostMcpToolSchema
  /** The document rendered by the shared Rust schema-ts core. */
  readonly sdk: string
}

/** How one host `mcp_reload` caller is bounded. */
export type HostMcpReloadOptions = McpReloadOptions

/** The one encoder body text crosses as bytes; stateless, so one is enough. */
const UTF8 = new TextEncoder()

/** The newline byte a block separator writes. */
const NEWLINE = 0x0a

/** One record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Bytes a base64 payload decodes to, without decoding it.
 *
 * The node's own arithmetic: ASCII whitespace is not part of the spelling, and
 * the trailing padding is what the four-character groups overcount.
 *
 * @param data - the base64 spelling the upstream sent.
 * @returns the decoded payload size.
 */
function decodedBytes(data: string): number {
  let length = 0
  for (let index = 0; index < data.length; index += 1) {
    const code = data.charCodeAt(index)
    const whitespace = code === 32 || (code >= 9 && code <= 13)
    if (!whitespace) length += 1
  }
  let padding = 0
  for (let index = data.length - 1; index >= 0 && padding < 2; index -= 1) {
    if (data.charCodeAt(index) !== 61) break
    padding += 1
  }
  return Math.max(0, Math.floor(length / 4) * 3 - padding)
}

/** One text block: its UTF-8 bytes are the body and its size is the payload. */
function textBlock(text: string): AnswerBlock {
  const body = UTF8.encode(text)
  return { kind: 'text', bytes: body.byteLength, body }
}

/** One embedded resource: its text is named, never written to the body. */
function resourceBlock(value: unknown): AnswerBlock {
  const resource = recordOf(value)
  const mime = resource?.['mimeType']
  const declared = typeof mime === 'string' ? { mime } : {}
  const text = resource?.['text']
  if (typeof text === 'string') {
    return { kind: 'resource', bytes: UTF8.encode(text).byteLength, ...declared }
  }
  const blob = resource?.['blob']
  if (typeof blob === 'string') {
    return { kind: 'resource', bytes: decodedBytes(blob), ...declared }
  }
  return { kind: 'resource', bytes: 0, ...declared }
}

/**
 * One content block, projected the way the node projects it.
 *
 * A block kind this build does not know is skipped rather than described: an
 * unknown `type` tag makes the upstream's answer undecodable, so it cannot reach
 * here as a block whose payload could be honestly named.
 *
 * @param value - one element of the answer's `content` array.
 * @returns the block, or `undefined` when it contributes no part.
 */
function blockOf(value: unknown): AnswerBlock | undefined {
  const block = recordOf(value)
  const declared = block?.['mimeType']
  const mime = typeof declared === 'string' ? { mime: declared } : {}
  switch (block?.['type']) {
    case 'text': {
      const text = block['text']
      return typeof text === 'string' ? textBlock(text) : undefined
    }
    case 'image':
    case 'audio': {
      const data = block['data']
      return {
        kind: block['type'] === 'audio' ? 'audio' : 'image',
        bytes: typeof data === 'string' ? decodedBytes(data) : 0,
        ...mime,
      }
    }
    case 'resource':
      return resourceBlock(block['resource'])
    case 'resource_link':
      // A link names a resource; it carries no payload of its own.
      return { kind: 'resource', bytes: 0, ...mime }
    default:
      return undefined
  }
}

/**
 * Every block of one call's answer, in response order.
 *
 * Only a text block and the structured half contribute body bytes. The
 * structured content is JSON text, so crossing the inline budget does not lose
 * it, exactly as on the node.
 *
 * @param answer - the upstream's `CallToolResult`, as the runtime normalized it.
 * @returns the blocks the facts name and the body folds.
 */
function blocksOf(answer: Json): readonly AnswerBlock[] {
  const envelope = recordOf(answer)
  const blocks: AnswerBlock[] = []
  const content = envelope?.['content']
  if (Array.isArray(content)) {
    for (const item of content) {
      const block = blockOf(item)
      if (block !== undefined) blocks.push(block)
    }
  }
  const structured = envelope?.['structuredContent']
  if (structured !== undefined) {
    const text = JSON.stringify(structured)
    if (text !== undefined) {
      const body = UTF8.encode(text)
      blocks.push({ kind: 'structured', mime: 'application/json', bytes: body.byteLength, body })
    }
  }
  return blocks
}

/**
 * The per-block half of the facts, in response order.
 *
 * `stored` describes the host-owned result, so it is only true when one exists:
 * an answer that fit carries its blocks in `value` and stores none of them.
 *
 * @param blocks - the answer's blocks.
 * @param stored - whether a result file exists for this answer.
 * @returns one fact per block.
 */
function partsOf(blocks: readonly AnswerBlock[], stored: boolean): FactPart[] {
  return blocks.map((block, index) => ({
    index,
    kind: block.kind,
    ...(block.mime === undefined ? {} : { mime: block.mime }),
    bytes: block.bytes,
    stored: stored && block.body !== undefined,
  }))
}

/**
 * One tool as a discovery row.
 *
 * The node's own projection: the name it listed, and the description only when
 * the server wrote one.
 *
 * @param tool - one `tools/list` entry.
 * @returns the summary row.
 */
function summaryOf(tool: McpTool): McpToolSummary {
  const row = recordOf(tool)
  const name = row?.['name']
  const description = row?.['description']
  return {
    name: typeof name === 'string' ? name : '',
    ...(typeof description === 'string' ? { description } : {}),
  }
}

/** The one vfs-core entry point this adapter calls: the shared text page reader. */
const { read_lines: readTextPage } = vfsCore

/** One text page as the vfs-core WASM binding publishes it. */
interface CoreTextPage {
  readonly text: string
  readonly pageStart: number
  readonly lastLine: number
  readonly totalLines: number
  readonly nextSelector?: readonly string[]
  readonly truncated: boolean
}

/** One resource text page, projected into the node's own page envelope. */
interface ResourceTextPage {
  readonly text: string
  readonly firstLine: number
  readonly lastLine: number
  readonly totalLines: number
  readonly nextSelector?: readonly string[]
  readonly truncated: boolean
}

/** The failure object the core answers instead of a page. */
interface CoreFailurePayload {
  readonly code?: unknown
  readonly message?: unknown
  readonly data?: unknown
}

/**
 * One core failure as the typed error the rest of this plane throws.
 *
 * The core's rejection is the JSON of the native `SelectorError::protocol`
 * shape, so a token the node would refuse is refused here with the same code,
 * message and data rather than as a bare string.
 */
function coreFailure(thrown: unknown): CoreError {
  const payload = thrown instanceof Error ? thrown.message : thrown
  if (typeof payload !== 'string') {
    return new CoreError('bad_frame', `vfs core failed: ${String(payload)}`)
  }
  let parsed: CoreFailurePayload
  try {
    parsed = JSON.parse(payload) as CoreFailurePayload
  } catch {
    return new CoreError('bad_frame', payload)
  }
  const code = typeof parsed.code === 'string' ? parsed.code : 'bad_frame'
  const message = typeof parsed.message === 'string' ? parsed.message : payload
  return parsed.data === undefined
    ? new CoreError(code as FailureCode, message)
    : new CoreError(code as FailureCode, message, parsed.data as Json)
}

/**
 * Page one resource's text through the shared core.
 *
 * The core owns the token grammar, line counting, folding, the byte budget and
 * the continuation; this function only names the `mcp.resource.text` capability
 * and restores the node's own `first_line` projection for an empty source.
 *
 * @param text - the whole text of the answer's text parts, in response order.
 * @param selector - the caller's tokens; absent names the default window.
 * @param maxBytes - the page's byte budget.
 * @returns the core's page, projected like the node's.
 */
function pageResourceText(
  text: string,
  selector: readonly string[] | undefined,
  maxBytes: number,
): ResourceTextPage {
  let page: CoreTextPage
  try {
    page = JSON.parse(
      readTextPage(
        JSON.stringify({
          text,
          tokens: selector ?? [],
          capability: READ_CAPABILITIES['mcp.resource.text'],
          maxBytes,
        }),
      ),
    ) as CoreTextPage
  } catch (thrown) {
    throw coreFailure(thrown)
  }
  return {
    text: page.text,
    firstLine: Math.max(1, page.pageStart),
    lastLine: page.lastLine,
    totalLines: page.totalLines,
    ...(page.nextSelector === undefined ? {} : { nextSelector: page.nextSelector }),
    truncated: page.truncated,
  }
}

/** One `resources/read` part: its wire shape, its fact row, and its text. */
interface ResourcePart {
  /** The protocol shape this part answers with, before the page is written into it. */
  readonly contents: McpResourceContents
  /** The fact row; `index` and `stored` are filled in by the answer. */
  readonly fact: Omit<FactPart, 'index' | 'stored'>
  /** The text this part still contributes to the one pageable document. */
  readonly text?: string
}

/**
 * One `resources/read` part, projected the way the node projects it.
 *
 * A text part keeps its text for the page fold. A blob becomes one placeholder
 * line naming its media type and base64 spelling, never the payload itself; its
 * fact counts the decoded bytes. A part with neither is not addressable and is
 * skipped rather than described.
 *
 * @param value - one element of the answer's `contents` array.
 * @returns the projected part, or `undefined` when it carries no resource.
 */
function resourcePartOf(value: unknown): ResourcePart | undefined {
  const contents = recordOf(value)
  if (contents === undefined) return undefined
  const uri = contents['uri']
  if (typeof uri !== 'string') return undefined
  const declaredMime = contents['mimeType']
  const mime = typeof declaredMime === 'string' ? declaredMime : undefined
  const wireMime = mime === undefined ? {} : { mimeType: mime }
  const factMime = mime === undefined ? {} : { mime }
  const text = contents['text']
  if (typeof text === 'string') {
    return {
      contents: { uri, ...wireMime, text },
      fact: { kind: 'text', ...factMime, bytes: UTF8.encode(text).byteLength },
      text,
    }
  }
  const blob = contents['blob']
  if (typeof blob !== 'string') return undefined
  // The node's own placeholder: the media type it can name, and the size of the
  // spelling it did not carry, so a caller knows what it did not get.
  const media = mime ?? 'application/octet-stream'
  return {
    contents: {
      uri,
      ...wireMime,
      text: `[Binary content: ${media}, ${Array.from(blob).length} base64 chars]`,
    },
    fact: { kind: 'resource', ...factMime, bytes: decodedBytes(blob) },
  }
}

/**
 * One resource answer as a static, paged `McpResult`.
 *
 * A multipart answer has one text page, not one per part: the text parts are the
 * one document in response order, so a page can cross a part boundary and the
 * page is carried by the first text part. Every part is still named in
 * `facts.parts` with the payload size the server sent. No `id` is ever present:
 * a resource is paged, never stored.
 *
 * @param answer - the upstream `ReadResourceResult`, JSON-normalized.
 * @param server - the addressed server, which the DTO names.
 * @param selector - the caller's line tokens; absent names the default window.
 * @param maxBytes - the page's byte budget.
 * @returns the wire's `McpResult` for a static resource page.
 */
function pagedResource(
  answer: Json,
  server: string,
  selector: readonly string[] | undefined,
  maxBytes: number,
): McpResult {
  const envelope = recordOf(answer)
  const declared = envelope?.['contents']
  const parts: ResourcePart[] = []
  if (Array.isArray(declared)) {
    for (const item of declared) {
      const part = resourcePartOf(item)
      if (part !== undefined) parts.push(part)
    }
  }
  const factsOf = (
    bytesSeen: number,
    bytesKept: number,
    totalLines: number,
    complete: boolean,
  ): Facts => ({
    bytes_seen: bytesSeen,
    bytes_kept: bytesKept,
    total_lines: totalLines,
    head_dropped: false,
    partial_first_line: false,
    source_complete: complete,
    parts: parts.map((part, index) => ({ ...part.fact, index, stored: false })),
  })
  const textParts = parts.flatMap((part, index) =>
    part.fact.kind === 'text' && part.text !== undefined ? [index] : [],
  )
  if (textParts.length === 0) {
    // A selector has nothing to select, and pretending an empty page means "the
    // selector was honored" would be a lie the caller cannot detect.
    if (selector !== undefined) {
      throw new CoreError('bad_frame', 'mcp_res selector needs a text resource', {
        reason: 'selector_unsupported',
        field: 'selector',
        action: 'mcp.resource.text',
        accepted: [],
      })
    }
    const value: McpResourceResult = {
      server,
      contents: parts.map((part) => part.contents),
      truncated: false,
    }
    return { value, facts: factsOf(0, 0, 0, true) }
  }
  // One document: a separator only continues a line the previous part left
  // open, and an empty part contributes no line, so the fold never invents one.
  let bytesSeen = 0
  let document = ''
  for (const index of textParts) {
    const text = parts[index].text ?? ''
    if (document.length > 0 && !document.endsWith('\n') && text.length > 0) document += '\n'
    bytesSeen += UTF8.encode(text).byteLength
    document += text
  }
  const page = pageResourceText(document, selector, maxBytes)
  const carrier = textParts[0]
  const textSet = new Set(textParts)
  const value: McpResourceResult = {
    server,
    contents: parts.map((part, index): McpResourceContents => {
      if (index === carrier) return { ...part.contents, text: page.text }
      if (textSet.has(index)) return { ...part.contents, text: '' }
      return part.contents
    }),
    first_line: page.firstLine,
    last_line: page.lastLine,
    total_lines: page.totalLines,
    truncated: page.truncated,
    ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
  }
  return {
    value,
    facts: factsOf(bytesSeen, UTF8.encode(page.text).byteLength, page.totalLines, !page.truncated),
  }
}

/**
 * One tool's schema-shaped half, without rendering anything.
 *
 * The fields are the shared renderer's input: the server that qualifies the
 * type, the tool's own name and description, and its raw schemas. A missing
 * `inputSchema` becomes `{}` exactly as the node's renderer reads it.
 *
 * @param server - configured server name.
 * @param tool - the exact catalog entry.
 * @returns the renderer's input shape.
 */
function toolSchemaOf(server: string, tool: McpTool): HostMcpToolSchema {
  const row = recordOf(tool) ?? {}
  const name = row['name']
  const description = row['description']
  // The runtime already normalized this catalog entry to lossless JSON, so the
  // schemas are safe to hand to the shared renderer without re-parsing them.
  const inputSchema = (row['inputSchema'] ?? {}) as Json
  const outputSchema = row['outputSchema'] === undefined ? undefined : (row['outputSchema'] as Json)
  return {
    server,
    name: typeof name === 'string' ? name : '',
    ...(typeof description === 'string' ? { description } : {}),
    input_schema: inputSchema,
    ...(outputSchema === undefined ? {} : { output_schema: outputSchema }),
  }
}

/**
 * The host plane is the `global` target, so its reload timeout says so.
 *
 * The runtime names the reason and the budget; the target is this adapter's own
 * knowledge and is added here rather than leaked into the neutral runtime.
 */
function withGlobalTarget(error: unknown): unknown {
  if (!(error instanceof CoreError)) return error
  const data = recordOf(error.data)
  if (data === undefined || data['reason'] !== REASON_MCP_RELOAD_IN_PROGRESS) return error
  // The runtime's own `data` is already wire JSON; this adds the target it runs as.
  const timedOut = { ...data, target: 'global' } as Json
  return new CoreError(error.code, error.message, timedOut)
}

/**
 * Build the host plane's port from the runtime this deployment started.
 *
 * @param options - the started runtime and the provider oversized answers use.
 * @returns the port the core's `global` MCP operations drive.
 */
export function createHostMcpPort(options: HostMcpAdapterOptions): HostMcpAdapter {
  const started = Promise.resolve(options.runtime)
  const inlineBytes = options.inlineBytes ?? DEFAULT_RESULT_BYTES
  const results = options.results
  let sharedRenderer: Promise<SchemaTs> | undefined
  function schemaRenderer(): Promise<SchemaTs> {
    sharedRenderer ??= (async () => {
      const wasm = await readFile(fileURLToPath(import.meta.resolve('schema-ts/wasm')))
      return loadSchemaTs({ wasm })
    })()
    return sharedRenderer
  }

  /**
   * File one answer under the caller's own result store, or hand it back whole.
   *
   * The body is the same fold the node performs: every text block's UTF-8 bytes,
   * then one newline that only closes a line the block left open, so a block's
   * own trailing newline never becomes a second, empty line. The provider decides
   * whether the answer crossed the budget; this function only says what the
   * answer held.
   *
   * @param provider - the host result provider.
   * @param agentId - the calling Agent, which owns whatever is stored.
   * @param answer - the upstream's answer, untouched.
   * @returns the wire's own `McpResult`.
   */
  function bounded(provider: HostResultProvider, agentId: string, answer: Json): McpResult {
    const blocks = blocksOf(answer)
    const stream = provider.foreground(agentId, inlineBytes)
    try {
      for (const block of blocks) {
        const body = block.body
        if (body === undefined) continue
        stream.write(body)
        if (body.at(-1) !== NEWLINE) stream.write(UTF8.encode('\n'))
      }
      const finished = stream.finish()
      const parts = partsOf(blocks, finished.id !== undefined)
      const facts: Facts = { ...finished.facts, parts }
      const id = finished.id
      // A fitting answer never left memory: it has no id and keeps the upstream
      // object as its value.
      if (id === undefined) return { value: answer, facts }
      const summary: McpSummary = {
        // A body-only stream writes nothing to the shell channels, so the body
        // is the whole of what it kept — the node's `stream.tail().body`.
        result: finished.tail.body,
        bytes: blocks.reduce((total, block) => total + block.bytes, 0),
        complete:
          facts.incomplete_reason === undefined && !facts.head_dropped && !facts.partial_first_line,
        parts,
      }
      return { value: summary, id, facts }
    } finally {
      stream.release()
    }
  }

  const port: HostMcpAdapter = {
    async list(server?: string, selector?: readonly string[]): Promise<readonly McpServerTools[]> {
      const runtime = await started
      const names = server === undefined ? runtime.listServers().map((row) => row.name) : [server]
      // One fresh walk per selected server, exactly as the node enumerates: a
      // catalog is one server's current answer, never a held entry from before.
      const rows: McpServerTools[] = []
      for (const name of names) {
        const tools = await runtime.listTools(name)
        const page = readItems(tools.map(summaryOf), selector, READ_CAPABILITIES['mcp.list'])
        rows.push({
          server: name,
          tools: [...page.items],
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        })
      }
      return rows
    },

    async resources(
      server: string,
      selector?: readonly string[],
    ): Promise<readonly McpServerResources[]> {
      const runtime = await started
      const listing = await runtime.listResources(server)
      // The item numbers are carried alongside the rows so the first-batch rule
      // is the core's own selection, not a second reading of the tokens.
      const numbered = listing.resources.map((resource, index) => ({ index: index + 1, resource }))
      const page = readItems(numbered, selector, READ_CAPABILITIES['mcp.resources'])
      const firstBatch = selector === undefined || page.items.some((row) => row.index === 1)
      return [
        {
          server,
          resources: page.items.map((row) => row.resource),
          // Templates are listed once, with the batch that holds item 1; a
          // continuation lists resources only, exactly as the node does.
          templates: firstBatch ? [...listing.templates] : [],
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
      ]
    },

    async resource(
      server: string,
      uri: string,
      selector?: readonly string[],
      maxBytes?: number,
    ): Promise<McpResult> {
      const runtime = await started
      const answer = await runtime.readResource(server, uri)
      // Static: the runtime hands back the server's own answer and this page is
      // the shared line core's decision, so the result carries no `id` at all.
      return pagedResource(answer, server, selector, maxBytes ?? inlineBytes)
    },

    async describe(server: string, tool: string): Promise<HostMcpToolDescription> {
      const runtime = await started
      const entry = await runtime.describeTool(server, tool)
      const schema = toolSchemaOf(server, entry)
      try {
        const renderer = await schemaRenderer()
        const sdk = renderer.renderMcpDescribe({
          server: schema.server,
          name: schema.name,
          ...(schema.description === undefined ? {} : { description: schema.description }),
          inputSchema: schema.input_schema,
          ...(schema.output_schema === undefined ? {} : { outputSchema: schema.output_schema }),
        })
        return { server, tool: entry, schema, sdk }
      } catch (thrown) {
        const detail = thrown instanceof Error ? thrown.message : String(thrown)
        const schemaError = thrown instanceof SchemaTsError ? thrown.code : 'wasm_unavailable'
        throw new CoreError(
          'upstream_error',
          `schema-ts could not describe ${server}/${tool}: ${detail}`,
          {
            reason: 'schema_render_failed',
            server,
            tool,
            schema_error: schemaError,
          },
        )
      }
    },

    async call(
      server: string,
      tool: string,
      args: Readonly<Record<string, unknown>>,
      callOptions: HostMcpCallOptions,
    ): Promise<McpResult> {
      // Refused before the upstream runs: an answer this deployment cannot store
      // is one no continuation could ever read, so producing it is waste.
      if (results === undefined) {
        throw new CoreError('gone', 'no host result provider is mounted', {
          reason: 'result_unavailable',
        })
      }
      const agent = callOptions.agent
      if (typeof agent !== 'string' || agent.length === 0) {
        throw new CoreError('bad_frame', 'a host MCP call must name the calling Agent', {
          reason: 'invalid_arguments',
          field: 'agent',
        })
      }
      const runtime = await started
      // The runtime owns both budgets: the timeout and the caller's signal
      // cancel the upstream request itself rather than only this wait.
      const answer = await runtime.callTool(server, tool, args, {
        timeout: callOptions.timeout,
        ...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
      })
      return bounded(results, agent, answer)
    },

    async reload(
      server: string | undefined,
      options: HostMcpReloadOptions,
    ): Promise<readonly McpReloadOutcome[]> {
      const runtime = await started
      try {
        return await runtime.reload(server, options)
      } catch (error) {
        throw withGlobalTarget(error)
      }
    },
  }
  return port
}
