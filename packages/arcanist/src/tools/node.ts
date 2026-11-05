import type { ToolSpec } from '#arcanist/tools/spec'

interface NodeArgs {
  readonly name?: string
}

/** `node` lists nodes, or returns one node's info. */
export const nodeTool: ToolSpec<NodeArgs> = {
  name: 'node',
  description: 'List nodes, or describe one node when name is given.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Node alias' },
    },
  },
  async execute(args, ctx) {
    return args.name === undefined ? ctx.node.list() : ctx.node.info(args.name)
  },
}
