import type { ToolSpec } from '#arcanist/tools/spec'

interface GlobalEditArgs {
  readonly file: string
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
}

/** `global_edit` replaces a literal string in one global-layer file. */
export const globalEditTool: ToolSpec<GlobalEditArgs> = {
  name: 'global_edit',
  description: 'Replace a literal string in one global-layer file.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['file', 'old_string', 'new_string'],
  },
  async execute(args, ctx) {
    return ctx.global.edit(args.file, {
      oldString: args.old_string,
      newString: args.new_string,
      replaceAll: args.replace_all ?? false,
    })
  },
}
