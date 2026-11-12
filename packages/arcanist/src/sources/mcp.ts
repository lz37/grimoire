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

import type {
  Facts,
  McpDescribeResult,
  McpListResult,
  McpResourcesResult,
  McpResult,
  McpSummary,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { McpSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The read hint and the honesty notes a stored answer carries. */
function factsNotes(facts: Facts, id: string, node: string): string[] {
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
    `${facts.total_lines} lines stored; read with result { node: "${node}", id: "${id}", selector: ["${selector}"] }`,
  )
  return notes
}

/** One bounded answer: the upstream value when it fit, the summary when it did not. */
function bounded(result: McpResult, node: string, render: (value: unknown) => string): Produced {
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
  notes.push(...factsNotes(result.facts, id, node))
  const tail = summary.result.endsWith('\n') ? summary.result.slice(0, -1) : summary.result
  return textProduced(summary, [tail, ...notes].filter((part) => part.length > 0).join('\n'))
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

function renderCatalog(result: McpListResult): string {
  return (
    result.servers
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

function renderResource(value: unknown): string {
  const resource = recordOf(value)
  if (Array.isArray(resource?.contents)) {
    const text =
      resource.contents
        .map((part) => {
          const block = recordOf(part)
          return typeof block?.text === 'string' ? block.text : JSON.stringify(part)
        })
        .join('\n') || '(empty resource)'
    const next = resource.next_selector
    const server = typeof resource.server === 'string' ? resource.server : '?'
    const first = recordOf(resource.contents[0])
    const uri = typeof first?.uri === 'string' ? first.uri : '?'
    return Array.isArray(next)
      ? `${text}\nnext: mcp { action: "resource", server: ${JSON.stringify(server)}, uri: ${JSON.stringify(uri)}, selector: ${JSON.stringify(next)} }`
      : text
  }
  return JSON.stringify(value, null, 2)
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

function workspaceOf(scope: Scope | undefined): Scope {
  if (scope?.workspace === undefined) {
    throw new CoreError(
      'target_required',
      'MCP needs a workspace; pass node/workspace or set anchor',
    )
  }
  return scope
}

/** MCP servers and tools over one workspace. */
export function mcpSource(rpc: RpcPort): McpSource {
  return {
    async list(scope, server, selector) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpListResult>(current.node, METHOD_MCP_LIST, {
        workspace: current.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
        ...(selector === undefined ? {} : { selector }),
      })
      return textProduced(result, renderCatalog(result))
    },

    async describe(scope, server, tool) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpDescribeResult>(current.node, METHOD_MCP_DESCRIBE, {
        workspace: current.workspace,
        server,
        tool,
      })
      return textProduced(result as unknown as Json, result.sdk)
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

    async call(scope, server, tool, args, maxBytes) {
      const current = workspaceOf(scope)
      const result = await rpc.request<McpResult>(current.node, METHOD_MCP_CALL, {
        workspace: current.workspace,
        server,
        tool,
        arguments: args,
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return bounded(result, current.node, renderContent)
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
      return bounded(result, current.node, renderResource)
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
  }
}
