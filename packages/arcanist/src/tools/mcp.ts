import { CoreError } from '#arcanist/domain/errors'
import { optionalScope, requiredScope } from '#arcanist/tools/scope'
import type { ToolSpec } from '#arcanist/tools/spec'

interface McpArgs {
  readonly action?: 'list' | 'call' | 'resource' | 'start' | 'stop' | 'restart'
  readonly node?: string
  readonly workspace?: string
  readonly server?: string
  readonly tool?: string
  readonly arguments?: Record<string, unknown>
  readonly uri?: string
}

/** `mcp` lists servers/tools, calls a tool, reads a resource, or controls a server. */
export const mcpTool: ToolSpec<McpArgs> = {
  name: 'mcp',
  description:
    'List MCP servers, expand one server, call one tool, read one resource, or start/stop/restart a server.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'call', 'resource', 'start', 'stop', 'restart'],
        description: 'Defaults to list',
      },
      node: { type: 'string' },
      workspace: { type: 'string' },
      server: { type: 'string' },
      tool: { type: 'string' },
      arguments: { type: 'object', additionalProperties: true },
      uri: { type: 'string' },
    },
  },
  async execute(args, ctx) {
    const action = args.action ?? 'list'

    if (action === 'list') {
      return ctx.mcp.list(optionalScope(args, ctx), args.server)
    }

    const scope = requiredScope(args, ctx)

    if (action === 'call') {
      if (args.server === undefined || args.tool === undefined) {
        throw new CoreError('upstream_error', 'call needs server and tool')
      }
      return ctx.mcp.call(scope, args.server, args.tool, args.arguments ?? {})
    }

    if (action === 'resource') {
      if (args.server === undefined || args.uri === undefined) {
        throw new CoreError('upstream_error', 'resource needs server and uri')
      }
      return ctx.mcp.resource(scope, args.server, args.uri)
    }

    return ctx.mcp.control(scope, action, args.server)
  },
}
