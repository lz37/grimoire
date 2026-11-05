import type { ToolSpec } from '#arcanist/tools/spec'

interface GlobalDeleteArgs {
  readonly file: string
}

/** `global_delete` removes one global-layer file (or a whole skill). */
export const globalDeleteTool: ToolSpec<GlobalDeleteArgs> = {
  name: 'global_delete',
  description: 'Remove one global-layer file or one whole skill.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string' },
    },
    required: ['file'],
  },
  async execute(args, ctx) {
    return ctx.global.delete(args.file)
  },
}
