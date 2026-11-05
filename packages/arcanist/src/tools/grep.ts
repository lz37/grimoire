import { assertPathShape } from '#arcanist/domain/path'
import { requiredScope } from '#arcanist/tools/scope'
import type { ToolSpec } from '#arcanist/tools/spec'

interface GrepArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly pattern: string
  readonly mode?: 'content' | 'count'
}

/** `grep` searches file contents under one directory. */
export const grepTool: ToolSpec<GrepArgs> = {
  name: 'grep',
  description: 'Search file contents under one directory. mode=count returns match counts.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      pattern: { type: 'string' },
      mode: { type: 'string', enum: ['content', 'count'] },
    },
    required: ['path', 'pattern'],
  },
  async execute(args, ctx) {
    const scope = requiredScope(args, ctx)
    assertPathShape(scope, args.path)
    return ctx.fs.grep(scope, args.path, args.pattern, { mode: args.mode })
  },
}
