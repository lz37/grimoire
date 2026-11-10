import { CoreError, type Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { McpSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'
import {
  DEFAULT_RESULT_BYTES,
  METHOD_MCP_CALL,
  METHOD_MCP_LIST,
  METHOD_MCP_RESOURCE,
  METHOD_MCP_RESOURCES,
  METHOD_MCP_RESTART,
  METHOD_MCP_START,
  METHOD_MCP_STOP,
} from 'sigil'
import type { Facts, McpResult, McpSummary } from 'sigil'

interface McpServerRow {
  readonly server: string
  readonly tools?: readonly { readonly name: string; readonly description?: string }[]
}

interface McpCatalog {
  readonly servers: readonly McpServerRow[]
}

interface McpResourceRow {
  readonly uri: string
  readonly mimeType?: string
}

interface McpTemplateRow {
  readonly uriTemplate: string
  readonly name?: string
}

interface McpResourcesRow {
  readonly server: string
  readonly resources?: readonly McpResourceRow[]
  readonly templates?: readonly McpTemplateRow[]
  readonly error?: { readonly code?: string; readonly message?: string }
}

interface McpResources {
  readonly servers: readonly McpResourcesRow[]
}

interface McpServerView extends McpServerRow {
  readonly resources?: readonly McpResourceRow[]
  readonly templates?: readonly McpTemplateRow[]
  readonly resourcesError?: string
}

function renderCatalog(catalog: { readonly servers: readonly McpServerView[] }): string {
  return (
    catalog.servers
      .map((server) => {
        const tools = server.tools?.map((tool) => tool.name).join(', ') ?? ''
        const resources = server.resources?.map((resource) => resource.uri).join(', ') ?? ''
        const error =
          server.resourcesError === undefined ? '' : ` (resources: ${server.resourcesError})`
        return `${server.server}: tools [${tools || 'none'}] resources [${resources || 'none'}]${error}`
      })
      .join('\n') || '(no MCP servers)'
  )
}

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

/**
 * One bounded answer: the upstream value when it fit, the summary when it did not.
 *
 * The node owns the bytes either way. A fitting answer is handed back exactly as
 * the server sent it, with its own renderer; a stored one is only its tail plus the
 * facts and the `result` read that reaches the rest.
 */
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

/** MCP servers and tools over one workspace. */
export function mcpSource(rpc: RpcPort): McpSource {
  return {
    async list(scope: Scope | undefined, server?: string): Promise<Produced> {
      if (scope?.workspace === undefined) {
        throw new CoreError(
          'target_required',
          'MCP needs a workspace; pass node/workspace or set anchor',
        )
      }
      const catalog = await rpc.request<McpCatalog>(scope.node, METHOD_MCP_LIST, {
        workspace: scope.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
      })

      if (server === undefined) {
        return textProduced(catalog as unknown as Json, renderCatalog(catalog))
      }

      let resources: McpResources | undefined
      let resourcesError: string | undefined
      try {
        resources = await rpc.request<McpResources>(scope.node, METHOD_MCP_RESOURCES, {
          workspace: scope.workspace,
          servers: [server],
        })
      } catch (error) {
        resourcesError = error instanceof Error ? error.message : String(error)
      }

      const view: { servers: McpServerView[] } = {
        servers: catalog.servers.map((row) => {
          const extra = resources?.servers.find((entry) => entry.server === row.server)
          return {
            ...row,
            ...(extra?.resources === undefined ? {} : { resources: extra.resources }),
            ...(extra?.templates === undefined ? {} : { templates: extra.templates }),
            ...(extra?.error === undefined
              ? {}
              : { resourcesError: extra.error.message ?? extra.error.code ?? 'unavailable' }),
            ...(extra === undefined && resourcesError !== undefined ? { resourcesError } : {}),
          }
        }),
      }
      return textProduced(view as unknown as Json, renderCatalog(view))
    },

    async call(scope, server, tool, args, maxBytes) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const result = await rpc.request<McpResult>(scope.node, METHOD_MCP_CALL, {
        workspace: scope.workspace,
        server,
        tool,
        arguments: args,
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return bounded(result, scope.node, renderContent)
    },

    async resource(scope, server, uri, maxBytes) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const result = await rpc.request<McpResult>(scope.node, METHOD_MCP_RESOURCE, {
        workspace: scope.workspace,
        server,
        uri,
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return bounded(result, scope.node, (value) => JSON.stringify(value, null, 2))
    },

    async control(scope, op, server) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const method =
        op === 'start' ? METHOD_MCP_START : op === 'stop' ? METHOD_MCP_STOP : METHOD_MCP_RESTART
      const result = await rpc.request<unknown>(scope.node, method, {
        workspace: scope.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
      })
      return textProduced(result as Json, `${op} ${server ?? 'all servers'}`)
    },
  }
}
