import { CoreError, READ_CAPABILITIES, readItems } from 'arcanist'
import { DEFAULT_RESULT_BYTES } from 'sigil'

import type { HostMcpCallOptions, HostMcpPort, Json } from 'arcanist'
import type {
  FactPart,
  FactPartKind,
  Facts,
  McpResult,
  McpServerTools,
  McpSummary,
  McpToolSummary,
} from 'sigil'

import type { HostMcpRuntime, McpTool } from '#dsh-grimoire/mcp/runtime'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

/**
 * The host plane's MCP adapter.
 *
 * The deployment's configured stdio servers answer `mcp_ls` and
 * `mcp_tool_call` on the `global` target through this port: the catalog is the
 * runtime's fresh `tools/list` walk, paged by the shared selector core, and a
 * call's answer is bounded by the host's own result provider with exactly the
 * projection the node uses — text blocks folded into one body, one block-boundary
 * newline, non-text blocks named in `facts.parts` and never inlined.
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
  /** Inline budget of one answer; defaults to the protocol's 50 KiB. */
  readonly inlineBytes?: number
}

/** The port this adapter answers; assignable to the core's neutral one. */
export interface HostMcpAdapter {
  list(server?: string, selector?: readonly string[]): Promise<readonly McpServerTools[]>
  call(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: HostMcpCallOptions,
  ): Promise<McpResult>
}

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

  const port = {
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
  } satisfies HostMcpPort
  return port
}
