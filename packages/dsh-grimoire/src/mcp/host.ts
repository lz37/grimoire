import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import {
  CoreError,
  READ_CAPABILITIES,
  programOf,
  readLinePage,
  readMcpCatalog,
  readMcpResource,
  readMcpResources,
} from 'arcanist'
import { loadSchemaTs, SchemaTsError } from 'schema-ts'
import { DEFAULT_RESULT_BYTES } from 'sigil'

import { REASON_MCP_RELOAD_IN_PROGRESS } from '#dsh-grimoire/mcp/runtime'

import type { HostMcpCallOptions, Json, McpAddressFact, McpResourcePartFact } from 'arcanist'
import type { SchemaTs } from 'schema-ts'
import type {
  FactPart,
  FactPartKind,
  Facts,
  McpListResult,
  McpResourceContents,
  McpResourceResult,
  McpResourcesResult,
  McpResult,
  McpServerResources,
  McpServerTools,
  McpSummary,
  McpToolSummary,
  ReadPage,
} from 'sigil'

import type {
  HostMcpRuntime,
  McpReloadOptions,
  McpReloadOutcome,
  McpTool,
} from '#dsh-grimoire/mcp/runtime'
import type { ForegroundResultStream, HostResultProvider } from '#dsh-grimoire/result/index'

/**
 * The host plane's MCP adapter.
 *
 * The deployment's configured network servers answer all six flat MCP operations on
 * the `global` target through this port. `mcp_ls`, `mcp_res_ls` and
 * `mcp_tool_describe` are the runtime's fresh enumerations, laid out as the one
 * Markdown document the node renders and paged by the same shared line driver;
 * `mcp_res` pages a resource's text through that same driver and is therefore
 * always static, never a stored result; `mcp_reload` reconciles the trusted map's
 * lifecycle; and `mcp_tool_call`'s answer is bounded by the host's own result
 * provider with exactly the projection the node uses — text blocks folded into
 * one body, one block-boundary newline, non-text blocks named in `facts.parts`
 * and never inlined.
 *
 * Every document here is laid out by the shared Rust renderer through the core's
 * WASM leaf: the row order, the table cells, the resource document and the window
 * are the same functions the node calls, so a host page and a node page are the
 * same page for the same facts. This adapter only names which facts to lay out.
 *
 * Describe returns the exact catalog entry plus that same rendered document,
 * paged as a `ReadPage`: the schema text is the shared renderer's, and this
 * adapter computes no TypeScript of its own.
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
   * Inline budget of one answer; defaults to the protocol's 50 KiB.
   */
  readonly inlineBytes?: number
}

/** The port this adapter answers; assignable to the core's neutral one. */
export interface HostMcpAdapter {
  /**
   * One page of every selected server's catalogue.
   *
   * The document is the shared renderer's: one table of tool summaries ordered by
   * server and tool name, with the selector's window already applied. `servers`
   * reports which of those rows the page covered.
   */
  list(server?: string, selector?: readonly string[]): Promise<McpListResult>
  /**
   * One server's resource page, laid out by the shared renderer.
   *
   * The runtime walked every upstream page, so this answer is one page of that
   * snapshot; `resources` and `templates` report which rows the window covered,
   * and templates are rows of the same document rather than a separate batch.
   */
  resources(server: string, selector?: readonly string[]): Promise<McpResourcesResult>
  /**
   * One resource's text page.
   *
   * Static: the answer is `McpResult` with no `id`, and its text is paged by the
   * shared line driver with a real continuation. Nothing here ever produces a
   * stored result a caller could only open with `result`.
   */
  resource(server: string, uri: string, selector?: readonly string[]): Promise<McpResult>
  /**
   * One tool's exact catalog entry, plus its model-facing page.
   *
   * `tool` is the upstream object unchanged. `page` is the deterministic
   * Markdown document the shared schema renderer produced, read as one page of
   * the shared line driver, so this adapter computes no TypeScript of its own.
   */
  describe(
    server: string,
    tool: string,
    selector?: readonly string[],
  ): Promise<HostMcpToolDescription>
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
  /** The exact catalog entry, untouched. */
  readonly tool: Json
  /** The document rendered by the shared Rust schema-ts core, read as one page. */
  readonly page: ReadPage
}

/** How one host `mcp_reload` caller is bounded. */
export type HostMcpReloadOptions = McpReloadOptions

/** The one encoder body text crosses as bytes; stateless, so one is enough. */
const UTF8 = new TextEncoder()

/** The newline byte a block separator writes. */
const NEWLINE = 0x0a

/**
 * The upstream tool answered, but its answer could not be boxed or stored.
 *
 * This is not a pre-dispatch refusal: the tool may already have had its effect,
 * so the message and `execution_completed` tell the caller not to replay it.
 */
function resultUnavailableAfterExecution(): CoreError {
  return new CoreError(
    'gone',
    'the MCP tool call completed, but its result could not be stored; do not repeat the tool call',
    { reason: 'result_unavailable', execution_completed: true },
  )
}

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
 * the server wrote one. The catalog layout takes the same row, and the wire's
 * `McpToolSummary` is what a covered row answers with, so one projection serves
 * both.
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

/**
 * One resource or template as the listing layout takes it.
 *
 * The address is `uri` for a resource and `uriTemplate` for a template, which is
 * the field a caller copies into a read. A row that names neither keeps the
 * empty address rather than a description of the object.
 *
 * @param row - one `resources/list` or `resources/templates/list` entry.
 * @param template - whether the row came from the templates list.
 * @returns the layout's row for it.
 */
function addressFactOf(row: Json, template: boolean): McpAddressFact {
  const value = recordOf(row) ?? {}
  const address = value[template ? 'uriTemplate' : 'uri']
  const name = value['name']
  const mime = value['mimeType']
  const description = value['description']
  return {
    address: typeof address === 'string' ? address : '',
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof mime === 'string' ? { mime } : {}),
    ...(typeof description === 'string' ? { description } : {}),
  }
}

/** One `resources/read` part: its wire identity, its fact row, and its body. */
interface ResourcePart {
  /** The protocol shape this part answers with: its address and media type. */
  readonly contents: McpResourceContents
  /** The fact row; `index` and `stored` are filled in by the answer. */
  readonly fact: Omit<FactPart, 'index' | 'stored'>
  /** The body the shared document layout takes. */
  readonly body: McpResourcePartFact
}

/**
 * One `resources/read` part, projected the way the node projects it.
 *
 * A text part keeps its own bytes for the one pageable document. A blob becomes
 * one placeholder line naming its media type and base64 length, never the
 * payload itself; its fact counts the decoded bytes. A part with neither is not
 * addressable and is skipped rather than described.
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
  const identity: McpResourceContents = mime === undefined ? { uri } : { uri, mimeType: mime }
  const mimeField = mime === undefined ? {} : { mime }
  const text = contents['text']
  if (typeof text === 'string') {
    return {
      contents: identity,
      fact: { kind: 'text', ...mimeField, bytes: UTF8.encode(text).byteLength },
      body: { ...mimeField, text },
    }
  }
  const blob = contents['blob']
  if (typeof blob !== 'string') return undefined
  return {
    contents: identity,
    fact: { kind: 'resource', ...mimeField, bytes: decodedBytes(blob) },
    // The layout's own placeholder names the media type it can and the size of
    // the spelling this protocol did not carry.
    body: { ...mimeField, base64Chars: Array.from(blob).length },
  }
}

/**
 * One resource answer as a static, paged `McpResult`.
 *
 * A multipart answer is one document, not one page per part: the parts keep
 * their response order, so a page can cross a part boundary, and every part
 * still keeps its own identity in `contents`. The document, its window and its
 * continuation are the shared layout's, so a resource page reads like any other
 * reading surface. No `id` is ever present: a resource is paged, never stored.
 *
 * @param answer - the upstream `ReadResourceResult`, JSON-normalized.
 * @param server - the addressed server, which the DTO names.
 * @param selector - the caller's line tokens; absent names the default window.
 * @returns the wire's `McpResult` for a static resource page.
 */
function pagedResource(
  answer: Json,
  server: string,
  selector: readonly string[] | undefined,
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
  const rendered = readMcpResource(
    parts.map((part) => part.body),
    selector,
  )
  const value: McpResourceResult = {
    server,
    contents: parts.map((part) => part.contents),
    page: rendered.page,
  }
  return {
    value,
    // A resource answer is never stored: these numbers describe the page rather
    // than a result file, and no part lives in one.
    facts: {
      bytes_seen: rendered.bytesSeen,
      bytes_kept: UTF8.encode(rendered.page.text).byteLength,
      total_lines: rendered.page.total_lines,
      head_dropped: false,
      partial_first_line: false,
      source_complete: !rendered.page.truncated,
      parts: parts.map((part, index) => ({ ...part.fact, index, stored: false })),
    },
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
   * Render one tool's document with the shared schema-ts core.
   *
   * A renderer failure is this plane's `schema_render_failed`, never a bare
   * string: the caller asked for a document this deployment could not produce.
   *
   * @param server - configured server name.
   * @param tool - tool name as the catalog spells it.
   * @param schema - the renderer's input shape.
   * @returns the rendered document, still unpaged.
   */
  async function renderedSchema(
    server: string,
    tool: string,
    schema: HostMcpToolSchema,
  ): Promise<string> {
    try {
      const renderer = await schemaRenderer()
      return renderer.renderMcpDescribe({
        server: schema.server,
        name: schema.name,
        ...(schema.description === undefined ? {} : { description: schema.description }),
        inputSchema: schema.input_schema,
        ...(schema.output_schema === undefined ? {} : { outputSchema: schema.output_schema }),
      })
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
   * @param programBytes - the caller's opted-in program budget, if any.
   * @returns the wire's own `McpResult`.
   */
  function bounded(
    provider: HostResultProvider,
    agentId: string,
    answer: Json,
    programBytes: number | undefined,
  ): McpResult {
    let stream: ForegroundResultStream | undefined
    try {
      const blocks = blocksOf(answer)
      const program = programOf(answer, programBytes)
      const extra = program === undefined ? {} : { program }
      stream = provider.foreground(agentId, inlineBytes)
      for (const block of blocks) {
        const body = block.body
        if (body === undefined) continue
        stream.write(body)
        if (body.at(-1) !== NEWLINE) stream.write(UTF8.encode('\n'))
      }
      const finished = stream.finish()
      // A failed append or seal reports facts instead of throwing when the host
      // storage poisons the stream. It is still open and the answer is not
      // readable, even if the core kept an id; the tool already answered, so
      // this is an execution-completed storage failure, never inline success.
      if (finished.facts.incomplete_reason === 'disconnect') {
        throw resultUnavailableAfterExecution()
      }
      const parts = partsOf(blocks, finished.id !== undefined)
      const facts: Facts = { ...finished.facts, parts }
      const id = finished.id
      // A fitting answer never left memory: it has no id and keeps the upstream
      // object as its value.
      if (id === undefined) return { value: answer, facts, ...extra }
      const isError = recordOf(answer)?.['isError']
      const summary: McpSummary = {
        ...(typeof isError === 'boolean' ? { isError } : {}),
        // A body-only stream writes nothing to the shell channels, so the body
        // is the whole of what it kept — the node's `stream.tail().body`.
        result: finished.tail.body,
        bytes: blocks.reduce((total, block) => total + block.bytes, 0),
        complete:
          facts.incomplete_reason === undefined && !facts.head_dropped && !facts.partial_first_line,
        parts,
      }
      return { value: summary, id, facts, ...extra }
    } catch (error) {
      // Preserve the one execution-completed failure a provider already raised;
      // wrapping it again would duplicate the recovery signal.
      if (error instanceof CoreError) {
        const data = recordOf(error.data)
        if (
          error.code === 'gone' &&
          data?.['reason'] === 'result_unavailable' &&
          data['execution_completed'] === true
        ) {
          throw error
        }
      }
      throw resultUnavailableAfterExecution()
    } finally {
      try {
        stream?.release()
      } catch {
        // `release` is documented never to throw; cleanup must not mask the answer.
      }
    }
  }

  const port: HostMcpAdapter = {
    async list(server?: string, selector?: readonly string[]): Promise<McpListResult> {
      const runtime = await started
      const names =
        server === undefined
          ? runtime
              .listServers()
              .filter((row) => row.status === 'running')
              .map((row) => row.name)
          : [server]
      const pending = () =>
        runtime
          .pendingConfig()
          .filter(
            (change) =>
              server === undefined || change.server === undefined || change.server === server,
          )
      const catalogs = await Promise.all(
        names.map(async (name) => ({
          server: name,
          tools: await runtime.listTools(name),
        })),
      ).catch((error: unknown) => {
        if (!(error instanceof CoreError)) throw error
        const changes = pending()
        if (!changes.length) throw error
        throw new CoreError(error.code, error.message, {
          ...recordOf(error.data),
          pending_config: changes,
        })
      })
      const page = readMcpCatalog(
        catalogs.map((catalog) => ({
          server: catalog.server,
          tools: catalog.tools.map(summaryOf),
        })),
        selector,
      )
      const servers: McpServerTools[] = catalogs.map((catalog, index) => ({
        server: catalog.server,
        // The covered rows are the layout's decision, in document order.
        tools: page.rows[index].map((tool) => summaryOf(catalog.tools[tool])),
        total: catalog.tools.length,
      }))
      const changes = pending()
      return {
        servers,
        page: page.page,
        ...(changes.length ? { pending_config: changes } : {}),
      }
    },

    async resources(server: string, selector?: readonly string[]): Promise<McpResourcesResult> {
      const runtime = await started
      const listing = await runtime.listResources(server)
      // The layout sorts and windows the rows; these facts only say what the
      // server enumerated, so the covered indices stay the renderer's answer.
      const page = readMcpResources(
        [
          {
            server,
            resources: listing.resources.map((row) => addressFactOf(row, false)),
            templates: listing.templates.map((row) => addressFactOf(row, true)),
          },
        ],
        selector,
      )
      const servers: McpServerResources[] = [
        {
          server,
          resources: page.resources[0].map((index) => listing.resources[index]),
          // A template is a row of the same document, so it is listed exactly
          // when the window covered it.
          templates: page.templates[0].map((index) => listing.templates[index]),
          total: listing.resources.length,
        },
      ]
      return { servers, page: page.page }
    },

    async resource(server: string, uri: string, selector?: readonly string[]): Promise<McpResult> {
      const runtime = await started
      const answer = await runtime.readResource(server, uri)
      // Static: the runtime hands back the server's own answer and this page is
      // the shared layout's decision, so the result carries no `id` at all.
      return pagedResource(answer, server, selector)
    },

    async describe(
      server: string,
      tool: string,
      selector?: readonly string[],
    ): Promise<HostMcpToolDescription> {
      const runtime = await started
      const entry = await runtime.describeTool(server, tool)
      const sdk = await renderedSchema(server, tool, toolSchemaOf(server, entry))
      // The document is schema-ts's own text; this only reads one page of it,
      // so the node and the host page the same bytes with the same driver.
      const page = readLinePage(sdk, selector, READ_CAPABILITIES['mcp.tool_describe'])
      return { tool: entry, page }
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
      return bounded(results, agent, answer, callOptions.programBytes)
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
