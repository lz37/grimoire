import { CoreError, type Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { McpSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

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
      const catalog = await rpc.request<McpCatalog>(scope.node, 'mcp.list', {
        workspace: scope.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
      })

      if (server === undefined) {
        return textProduced(catalog as unknown as Json, renderCatalog(catalog))
      }

      let resources: McpResources | undefined
      let resourcesError: string | undefined
      try {
        resources = await rpc.request<McpResources>(scope.node, 'mcp.resources', {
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

    async call(scope, server, tool, args) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const result = await rpc.request<unknown>(scope.node, 'mcp.call', {
        workspace: scope.workspace,
        server,
        tool,
        arguments: args,
      })
      return textProduced(result as Json, renderContent(result))
    },

    async resource(scope, server, uri) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const result = await rpc.request<unknown>(scope.node, 'mcp.resource', {
        workspace: scope.workspace,
        server,
        uri,
      })
      return textProduced(result as Json, JSON.stringify(result, null, 2))
    },

    async control(scope, op, server) {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'MCP needs a workspace')
      }
      const method = op === 'start' ? 'mcp.start' : op === 'stop' ? 'mcp.stop' : 'mcp.restart'
      const result = await rpc.request<unknown>(scope.node, method, {
        workspace: scope.workspace,
        ...(server === undefined ? {} : { servers: [server] }),
      })
      return textProduced(result as Json, `${op} ${server ?? 'all servers'}`)
    },
  }
}
