import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'
import type { ToolSpec } from '#arcanist/tools/spec'

interface ReadArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly offset?: number
  readonly limit?: number
  readonly mode?: 'text' | 'img'
}

/** `read` reads one file window, lists one directory, or reads one image. */
export const readTool: ToolSpec<ReadArgs> = {
  name: 'read',
  description:
    'Read a file or list a directory on a node. Set mode to "img" to read a PNG/JPEG/WebP/GIF file as an image. node/workspace may be omitted when anchor is set.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      workspace: { type: 'string', description: 'Workspace alias; falls back to anchor' },
      path: {
        type: 'string',
        description: 'Relative path when workspace is set, absolute otherwise',
      },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 2000 },
      mode: {
        type: 'string',
        enum: ['text', 'img'],
        description:
          'text reads a line window; img reads a PNG/JPEG/WebP/GIF file as an image attachment',
      },
    },
    required: ['path'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    assertPathShape(scope, args.path)
    return ctx.fs.read(scope, args.path, {
      offset: args.offset ?? 1,
      limit: args.limit ?? 200,
      mode: args.mode ?? 'text',
    })
  },
}
