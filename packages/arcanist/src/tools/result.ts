import type { ToolSpec } from '#arcanist/tools/spec'

interface ResultArgs {
  readonly id?: string
  readonly offset?: number
  readonly limit?: number
}

/** `result` lists snapshots or reads one by id. */
export const resultTool: ToolSpec<ResultArgs> = {
  name: 'result',
  description: 'List result snapshots, or read one by id.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 2000 },
    },
  },
  async execute(args, ctx) {
    if (args.id === undefined) return ctx.results.list(ctx.agentId)
    return ctx.results.read(ctx.agentId, args.id, {
      offset: args.offset ?? 1,
      limit: args.limit ?? 200,
      mode: 'text',
    })
  },
}
