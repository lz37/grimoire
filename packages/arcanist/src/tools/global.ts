import type { ToolSpec } from '#arcanist/tools/spec'

interface GlobalArgs {
  readonly file?: string
}

/** `global` lists entries or reads one file from the dsh-side layer. */
export const globalTool: ToolSpec<GlobalArgs> = {
  name: 'global',
  description: 'List global-layer files, or read one when file is given.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Relative file, e.g. AGENTS.md' },
    },
  },
  async execute(args, ctx) {
    return args.file === undefined ? ctx.global.list() : ctx.global.read(args.file)
  },
}
