import {
  DEFAULT_RESULT_BYTES,
  METHOD_MCP_CALL,
  METHOD_MCP_DESCRIBE,
  METHOD_MCP_LIST,
  METHOD_MCP_RESOURCE,
  METHOD_MCP_RESOURCES,
  METHOD_MCP_RESTART,
  METHOD_MCP_START,
  METHOD_MCP_STOP,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLines } from '#arcanist/selection/lines'
import { resultReadContinuation } from '#arcanist/sources/result'

import type {
  Facts,
  McpDescribeResult,
  McpListResult,
  McpResourcesResult,
  McpResult,
  McpServerTools,
  McpSummary,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { HostMcpPort, RpcPort } from '#arcanist/ports/types'
import type { McpSource, ResultPlace, ToolSurface } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The read hint and the honesty notes a stored answer carries. */
function factsNotes(facts: Facts, place: ResultPlace, id: string, surface: ToolSurface): string[] {
  const notes: string[] = []
  if (facts.head_dropped) {
    notes.push('the head was dropped to stay within the retention budget')
  }
  if (facts.partial_first_line) {
    notes.push('the first line is only its tail')
  }
  if (facts.incomplete_reason !== undefined) {
    notes.push(`incomplete (${facts.incomplete_reason})`)
  }
  const selector = facts.total_lines > 200 ? '-200' : `1-${Math.max(facts.total_lines, 1)}`
  notes.push(
    `${facts.total_lines} lines stored; read with ${resultReadContinuation(place, surface, id, [selector])}`,
  )
  return notes
}

/** One bounded dynamic answer: the upstream value when it fit, the summary when it did not. */
function bounded(
  result: McpResult,
  place: ResultPlace,
  render: (value: unknown) => string,
  surface: ToolSurface,
): Produced {
  if (result.id === undefined) {
    return textProduced(result.value as Json, render(result.value))
  }
  const id = result.id
  const summary = result.value as McpSummary
  const notes: string[] = []
  if (!summary.complete) {
    notes.push('the stored result does not hold the whole answer')
  }
  const skipped = summary.parts.filter((part) => !part.stored)
  if (skipped.length > 0) {
    const described = skipped
      .map(
        (part) => `${part.kind}${part.mime === undefined ? '' : ` ${part.mime}`} (${part.bytes} B)`,
      )
      .join(', ')
    notes.push(`${skipped.length} block(s) not stored: ${described}`)
  }
  notes.push(...factsNotes(result.facts, place, id, surface))
  const tail = summary.result.endsWith('\n') ? summary.result.slice(0, -1) : summary.result
  return textProduced(summary, [tail, ...notes].filter((part) => part.length > 0).join('\n'))
}

/**
 * One static answer: rendered from the value, never through a stored result.
 *
 * A resource's text is paged by the node itself, so an `id` would mean a static
 * body was replaced by a pointer the caller can only open with `result`. That is
 * a wire-contract violation here, and refusing it is the only honest answer.
 */
function staticAnswer(result: McpResult, render: (value: unknown) => string): Produced {
  if (result.id !== undefined) {
    throw new CoreError('bad_frame', 'a static MCP answer must not be stored as a result', {
      reason: 'static_result',
      id: result.id,
    })
  }
  return textProduced(result.value as Json, render(result.value))
}

function nextLine(
  action: 'list' | 'resources',
  server: string,
  selector: readonly string[] | undefined,
): string {
  return selector === undefined
    ? ''
    : `\nnext: mcp { action: "${action}", server: ${JSON.stringify(server)}, selector: ${JSON.stringify(selector)} }`
}

function renderCatalog(servers: readonly McpServerTools[]): string {
  return (
    servers
      .map((row) => {
        const tools = row.tools.map((tool) => tool.name).join(', ')
        return `${row.server}: tools [${tools || 'none'}]${nextLine('list', row.server, row.next_selector)}`
      })
      .join('\n') || '(no MCP servers)'
  )
}

function renderResources(result: McpResourcesResult): string {
  return (
    result.servers
      .map((row) => {
        if (row.error !== undefined) {
          return `${row.server}: ${row.error.message ?? row.error.code ?? 'unavailable'}`
        }
        const resources = row.resources
          .map((resource) => {
            const value = recordOf(resource)
            return typeof value?.uri === 'string' ? value.uri : JSON.stringify(resource)
          })
          .join(', ')
        const templates = row.templates
          .map((template) => {
            const value = recordOf(template)
            return typeof value?.uriTemplate === 'string'
              ? value.uriTemplate
              : JSON.stringify(template)
          })
          .join(', ')
        return `${row.server}: resources [${resources || 'none'}] templates [${templates || 'none'}]${nextLine('resources', row.server, row.next_selector)}`
      })
      .join('\n') || '(no resources)'
  )
}

/**
 * One resource page, plus the same read continued.
 *
 * The node already paged the text and chose the unread ranges, so the host only
 * renders what crossed and repeats the call with the selector the node offered.
 */
function renderResource(value: unknown, node: string, workspace: string, uri: string): string {
  const resource = recordOf(value)
  if (!Array.isArray(resource?.contents)) {
    return JSON.stringify(value, null, 2)
  }
  const body = resource.contents
    .map((part) => {
      const block = recordOf(part)
      return typeof block?.text === 'string' ? block.text : JSON.stringify(part)
    })
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n')
  const total = resource.total_lines
  const text =
    body.length > 0
      ? body
      : typeof total === 'number' && total > 0
        ? '(empty page)'
        : '(empty resource)'
  const next = resource.next_selector
  if (!Array.isArray(next)) return text
  const server = typeof resource.server === 'string' ? resource.server : '?'
  return `${text}\nnext: mcp { action: "resource", node: ${JSON.stringify(node)}, workspace: ${JSON.stringify(workspace)}, server: ${JSON.stringify(server)}, uri: ${JSON.stringify(uri)}, selector: ${JSON.stringify(next)} }`
}

function renderContent(result: unknown): string {
  const envelope = recordOf(result)
  if (envelope === undefined || !Array.isArray(envelope.content)) {
    return JSON.stringify(result)
  }
  return envelope.content
    .map((part) => {
      const block = recordOf(part)
      const text = block?.text
      return block?.type === 'text' && typeof text === 'string' ? text : JSON.stringify(part)
    })
    .join('\n')
}

/** A scope whose workspace the call already resolved; MCP never runs outside one. */
type WorkspaceScope = Scope & { readonly workspace: string }

/**
 * The deployment's host MCP provider, or the refusal a global call owes.
 *
 * Nothing here falls back: a deployment that mounted no host plane has no
 * catalog and no tool to call, so it answers `mcp_unavailable` rather than
 * addressing a node the caller never named.
 */
function hostOf(host: HostMcpPort | undefined): HostMcpPort {
  if (host === undefined) {
    throw new CoreError('mcp_unavailable', 'no host MCP runtime is mounted', {
      reason: 'mcp_unavailable',
    })
  }
  return host
}

function workspaceOf(scope: Scope | undefined): WorkspaceScope {
  const workspace = scope?.workspace
  if (scope === undefined || workspace === undefined) {
    throw new CoreError(
      'target_required',
      'MCP needs a workspace; pass node/workspace or set anchor',
    )
  }
  return {
    node: scope.node,
    workspace,
    ...(scope.root === undefined ? {} : { root: scope.root }),
  }
}

/** MCP servers and tools over one workspace, plus the host plane when mounted. */
export function mcpSource(rpc: RpcPort, host?: HostMcpPort): McpSource {
  return {
    async list(scope, server, selector) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpListResult>(current.node, METHOD_MCP_LIST, {
        workspace: current.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
        ...(selector === undefined ? {} : { selector }),
      })
      return textProduced(result, renderCatalog(result.servers))
    },

    async describe(scope, server, tool, selector) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpDescribeResult>(current.node, METHOD_MCP_DESCRIBE, {
        workspace: current.workspace,
        server,
        tool,
      })
      // An absent selector is the legacy whole document; a selector array is the
      // paged form, even when empty, so a flat call that omitted the selector
      // still gets the target's default first page and its continuation.
      if (selector === undefined) {
        return textProduced(result as unknown as Json, result.sdk)
      }
      // The rendered SDK text carries both the argument type and the raw schema
      // block, so it is the whole static body: page it here and keep no copy.
      const page = readLines(result.sdk, selector, READ_CAPABILITIES['mcp.tool_describe'])
      const text =
        page.totalLines === 0
          ? '(no description)'
          : page.text.length === 0
            ? '(empty page)'
            : page.text
      const rendered =
        page.nextSelector === undefined
          ? text
          : `${text}\nnext: mcp { action: "describe", node: ${JSON.stringify(current.node)}, workspace: ${JSON.stringify(current.workspace)}, server: ${JSON.stringify(server)}, tool: ${JSON.stringify(tool)}, selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          server,
          tool,
          first_line: page.firstLine,
          last_line: page.lastLine,
          total_lines: page.totalLines,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        rendered,
      )
    },

    async resources(scope, server, selector) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpResourcesResult>(current.node, METHOD_MCP_RESOURCES, {
        workspace: current.workspace,
        servers: [server],
        ...(selector === undefined ? {} : { selector }),
      })
      return textProduced(result as unknown as Json, renderResources(result))
    },

    async call(scope, server, tool, args, maxBytes, surface = 'grouped') {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpResult>(current.node, METHOD_MCP_CALL, {
        workspace: current.workspace,
        server,
        tool,
        arguments: args,
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return bounded(result, scope, renderContent, surface)
    },

    async resource(scope, server, uri, selector, maxBytes) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpResult>(current.node, METHOD_MCP_RESOURCE, {
        workspace: current.workspace,
        server,
        uri,
        ...(selector === undefined ? {} : { selector }),
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return staticAnswer(result, (value) =>
        renderResource(value, current.node, current.workspace, uri),
      )
    },

    async control(scope, op, server) {
      const current = workspaceOf(scope)
      const method =
        op === 'start' ? METHOD_MCP_START : op === 'stop' ? METHOD_MCP_STOP : METHOD_MCP_RESTART
      const result = await rpc.request<unknown>(current.node, method, {
        workspace: current.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
      })
      return textProduced(result as Json, `${op} ${server ?? 'all servers'}`)
    },

    async hostList(server, selector) {
      const servers = await hostOf(host).list(server, selector)
      // The rows are the wire's own DTOs and the renderer is the one the node
      // plane uses, so a global page reads exactly like a node page.
      return textProduced({ servers: [...servers] }, renderCatalog(servers))
    },

    async hostCall(server, tool, args, options, surface = 'grouped') {
      const result = await hostOf(host).call(server, tool, args, options)
      // A host overflow is the same envelope: the tail, its block facts and a
      // result continuation owned by the host provider.
      return bounded(result, { kind: 'global' }, renderContent, surface)
    },
  }
}
