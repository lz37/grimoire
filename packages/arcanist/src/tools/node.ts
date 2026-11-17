import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector, selectorPropertyForActions } from '#arcanist/selection/schema'

import type { ToolSpec } from '#arcanist/tools/spec'

interface NodeArgs {
  readonly name?: string
  readonly selector?: readonly string[]
}

/** `node` lists nodes, or returns one node's info. */
export const nodeTool: ToolSpec<NodeArgs> = {
  name: 'node',
  description: 'List nodes, or describe one node when name is given.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Node alias' },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['node.list'],
        READ_CAPABILITIES['node.info'],
      ]),
    },
  },
  async execute(args, ctx) {
    if (args.name !== undefined) {
      assertSelector(READ_CAPABILITIES['node.info'], args.selector)
      return ctx.node.info(args.name, args.selector)
    }
    assertSelector(READ_CAPABILITIES['node.list'], args.selector)
    return ctx.node.list(args.selector)
  },
}
