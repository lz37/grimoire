import { textProduced } from '#arcanist/render/text'

import type { ToolSpec } from '#arcanist/tools/spec'

interface AnchorArgs {
  readonly node?: string
  readonly workspace?: string
  readonly agent?: string
}

/** `anchor` replaces the whole default node/workspace for an agent. */
export const anchorTool: ToolSpec<AnchorArgs> = {
  name: 'anchor',
  description:
    'Replace the default node/workspace for this agent. Omitted fields become undefined; explicit call fields always win.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Default node alias' },
      workspace: { type: 'string', description: 'Default workspace alias' },
      agent: { type: 'string', description: 'Target agent id; defaults to the caller' },
    },
  },
  async execute(args, ctx) {
    const next = ctx.anchors.replace(args.agent ?? ctx.agentId, {
      node: args.node,
      workspace: args.workspace,
    })
    return textProduced(
      { node: next.node ?? null, workspace: next.workspace ?? null },
      JSON.stringify(next),
    )
  },
}
