import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface WriteArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly content: string
}

/** `write` creates or replaces one file. */
export const writeTool: ToolSpec<WriteArgs> = {
  name: 'write',
  description: 'Create or fully replace a UTF-8 file on a node.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    assertPathShape(scope, args.path)
    return ctx.fs.write(scope, args.path, args.content)
  },
}
