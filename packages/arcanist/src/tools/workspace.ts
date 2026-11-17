import { CoreError } from '#arcanist/domain/errors'
import { openWorkspaceWithMcp } from '#arcanist/operations/workspace'
import { HOST_WORKSPACE_CLOSE_TIMEOUT_MS } from '#arcanist/runtime/bindings'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import {
  assertNoSelector,
  assertSelector,
  selectorPropertyForActions,
} from '#arcanist/selection/schema'
import { agentIdentity } from '#arcanist/tools/spec'

import type { ToolSpec } from '#arcanist/tools/spec'

interface WorkspaceArgs {
  readonly action?: 'list' | 'open' | 'close' | 'reload' | 'status'
  readonly node?: string
  readonly name?: string
  readonly path?: string
  readonly selector?: readonly string[]
}

/** `workspace` lists aliases and drives open/close/reload/status. */
export const workspaceTool: ToolSpec<WorkspaceArgs> = {
  name: 'workspace',
  description:
    'List workspaces or open/close/reload/status one. open binds a real path to an alias; other tools use that alias.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'open', 'close', 'reload', 'status'],
        description: 'Defaults to list',
      },
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      name: { type: 'string', description: 'Workspace alias' },
      path: { type: 'string', description: 'Real absolute path for open' },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['workspace.list'],
        READ_CAPABILITIES['workspace.status'],
      ]),
    },
  },
  async execute(args, ctx) {
    const action = args.action ?? 'list'
    const node = args.node ?? ctx.anchor.node

    if (action === 'list') {
      assertSelector(READ_CAPABILITIES['workspace.list'], args.selector)
      return ctx.workspace.list(node, args.selector)
    }
    if (action === 'status') {
      assertSelector(READ_CAPABILITIES['workspace.status'], args.selector)
    } else {
      assertNoSelector(`workspace.${action}`, args.selector)
    }

    if (node === undefined) {
      throw new CoreError('node_required', 'pass node or set anchor')
    }

    if (action === 'open') {
      if (args.path === undefined) {
        throw new CoreError('path_invalid', 'open needs a real path')
      }
      return openWorkspaceWithMcp(ctx, node, args.path, args.name)
    }

    if (args.name === undefined) {
      throw new CoreError('ws_unknown', `${action} needs a workspace name`)
    }
    if (action === 'close') {
      // The grouped tool exposes no timeout, so the host grants its own finite
      // graceful wait; the flat tool's caller supplies theirs.
      const agent = agentIdentity(ctx.agentId)
      return ctx.workspace.close(node, args.name, {
        timeoutMs: HOST_WORKSPACE_CLOSE_TIMEOUT_MS,
        ...(agent === undefined ? {} : { agent }),
      })
    }
    if (action === 'reload') return ctx.workspace.reload(node, args.name)
    return ctx.workspace.status(node, args.name, args.selector)
  },
}
