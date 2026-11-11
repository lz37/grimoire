import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface EditArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
}

/** `edit` performs a literal replacement. */
export const editTool: ToolSpec<EditArgs> = {
  name: 'edit',
  description: 'Replace a literal string in a file. Ambiguous matches require replace_all.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    assertPathShape(scope, args.path)
    return ctx.fs.edit(scope, args.path, {
      oldString: args.old_string,
      newString: args.new_string,
      replaceAll: args.replace_all ?? false,
    })
  },
}
