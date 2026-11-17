import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import {
  assertNoSelector,
  assertSelector,
  selectorPropertyForActions,
} from '#arcanist/selection/schema'
import { optionalScope, requiredScope } from '#arcanist/tools/scope'

import type { Scope } from '#arcanist/domain/scope'
import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext, ToolSpec } from '#arcanist/tools/spec'

type McpAction =
  | 'list'
  | 'describe'
  | 'resources'
  | 'resource'
  | 'call'
  | 'start'
  | 'stop'
  | 'restart'

type McpField = 'server' | 'tool' | 'uri'

interface McpArgs {
  readonly action?: McpAction
  readonly node?: string
  readonly workspace?: string
  readonly server?: string
  readonly tool?: string
  readonly arguments?: Record<string, unknown>
  readonly uri?: string
  readonly selector?: readonly string[]
  readonly max_bytes?: number
}

interface ActionSpec {
  readonly read?: ReadCapability
  readonly required?: readonly McpField[]
  readonly forbidden?: Partial<Record<McpField, string>>
  run(args: McpArgs, ctx: ToolContext): Promise<Produced>
}

type ActionHandler = ((args: McpArgs, ctx: ToolContext) => Promise<Produced>) & {
  readonly capability?: ReadCapability
}

function requiredField(args: McpArgs, field: McpField): string {
  const value = args[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new CoreError('bad_frame', `${args.action ?? 'list'} needs ${field}`, {
      reason: 'invalid_params',
      field,
    })
  }
  return value
}

function groupedWorkspace(scope: Scope | undefined): Scope {
  if (scope === undefined || scope.workspace === undefined) {
    throw new CoreError(
      'target_required',
      'MCP needs a workspace; pass node/workspace or set anchor',
    )
  }
  return scope
}

function defineAction(spec: ActionSpec): ActionHandler {
  return Object.assign(
    async (args: McpArgs, ctx: ToolContext): Promise<Produced> => {
      const action = args.action ?? 'list'
      for (const field of spec.required ?? []) requiredField(args, field)
      for (const [field, hint] of Object.entries(spec.forbidden ?? {})) {
        if (args[field as McpField] !== undefined) {
          throw new CoreError('bad_frame', `${action} does not take ${field}; ${hint}`, {
            reason: 'invalid_params',
            field,
          })
        }
      }
      if (spec.read === undefined) {
        assertNoSelector(action, args.selector)
      } else {
        assertSelector(spec.read, args.selector)
      }
      return spec.run(args, ctx)
    },
    { capability: spec.read },
  )
}

const MCP_ACTIONS = {
  list: defineAction({
    read: READ_CAPABILITIES['mcp.list'],
    forbidden: { tool: 'use action describe' },
    run: (args, ctx) => {
      if (args.selector !== undefined && args.server === undefined) {
        throw new CoreError('bad_frame', 'list selector needs server', {
          reason: 'target_required',
          field: 'selector',
        })
      }
      const scope = optionalScope(args, ctx)
      return ctx.mcp.list(
        scope === undefined ? undefined : groupedWorkspace(scope),
        args.server,
        args.selector,
      )
    },
  }),
  describe: defineAction({
    read: READ_CAPABILITIES['mcp.tool_describe'],
    required: ['server', 'tool'],
    run: (args, ctx) =>
      ctx.mcp.describe(
        groupedWorkspace(requiredScope(args, ctx)),
        requiredField(args, 'server'),
        requiredField(args, 'tool'),
        args.selector,
      ),
  }),
  resources: defineAction({
    read: READ_CAPABILITIES['mcp.resources'],
    required: ['server'],
    run: (args, ctx) =>
      ctx.mcp.resources(
        groupedWorkspace(requiredScope(args, ctx)),
        requiredField(args, 'server'),
        args.selector,
      ),
  }),
  resource: defineAction({
    read: READ_CAPABILITIES['mcp.resource.text'],
    required: ['server', 'uri'],
    run: (args, ctx) =>
      ctx.mcp.resource(
        groupedWorkspace(requiredScope(args, ctx)),
        requiredField(args, 'server'),
        requiredField(args, 'uri'),
        args.selector,
        args.max_bytes,
      ),
  }),
  call: defineAction({
    required: ['server', 'tool'],
    run: (args, ctx) =>
      ctx.mcp.call(
        groupedWorkspace(requiredScope(args, ctx)),
        requiredField(args, 'server'),
        requiredField(args, 'tool'),
        args.arguments ?? {},
        args.max_bytes,
        'grouped',
        { signal: ctx.signal },
      ),
  }),
  start: defineAction({
    run: (args, ctx) =>
      ctx.mcp.control(groupedWorkspace(requiredScope(args, ctx)), 'start', args.server),
  }),
  stop: defineAction({
    run: (args, ctx) =>
      ctx.mcp.control(groupedWorkspace(requiredScope(args, ctx)), 'stop', args.server),
  }),
  restart: defineAction({
    run: (args, ctx) =>
      ctx.mcp.control(groupedWorkspace(requiredScope(args, ctx)), 'restart', args.server),
  }),
} satisfies Record<McpAction, ActionHandler>

function actionCapabilities(actions: typeof MCP_ACTIONS): readonly ReadCapability[] {
  return Object.values(actions).flatMap((action) =>
    action.capability === undefined ? [] : [action.capability],
  )
}

/** `mcp` lists summaries, describes one tool, reads resources, calls, or controls servers. */
export const mcpTool: ToolSpec<McpArgs> = {
  name: 'mcp',
  description:
    'List tool summaries, describe one full tool, list/read resources, call a tool, ' +
    'or control a server. Selector rules are generated per action from the capability table.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: Object.keys(MCP_ACTIONS),
        description: 'Defaults to list',
      },
      node: { type: 'string' },
      workspace: { type: 'string' },
      server: { type: 'string' },
      tool: { type: 'string' },
      arguments: { type: 'object', additionalProperties: true },
      uri: { type: 'string' },
      selector: selectorPropertyForActions(actionCapabilities(MCP_ACTIONS)),
      max_bytes: { type: 'integer', minimum: 1 },
    },
  },
  execute: (args, ctx) => MCP_ACTIONS[args.action ?? 'list'](args, ctx),
}
