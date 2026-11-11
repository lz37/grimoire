import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface DeleteArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly recursive?: boolean
}

/** `delete` removes one file, link, or (with recursive) a tree. */
export const deleteTool: ToolSpec<DeleteArgs> = {
  name: 'delete',
  description: 'Remove a file or directory on a node. Non-empty directories need recursive.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      recursive: { type: 'boolean' },
    },
    required: ['path'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    assertPathShape(scope, args.path)
    return ctx.fs.delete(scope, args.path, args.recursive ?? false)
  },
}
