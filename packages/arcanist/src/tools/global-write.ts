import type { ToolSpec } from '#arcanist/tools/spec'

interface GlobalWriteArgs {
  readonly file: string
  readonly content: string
}

/** `global_write` replaces one global-layer file. */
export const globalWriteTool: ToolSpec<GlobalWriteArgs> = {
  name: 'global_write',
  description: 'Create or replace one file in the dsh-side global layer.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['file', 'content'],
  },
  async execute(args, ctx) {
    return ctx.global.write(args.file, args.content)
  },
}
