import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'
import type { ToolSpec } from '#arcanist/tools/spec'

interface ReadArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly selector?: readonly string[]
  readonly max_bytes?: number
  readonly mode?: 'text' | 'img'
}

/** `read` reads one page of a file, lists one directory, or reads one image. */
export const readTool: ToolSpec<ReadArgs> = {
  name: 'read',
  description:
    'Read a file or list a directory on a node. selector is a list of line ranges ("100-200", "-100", "100+20") plus "raw", the same grammar result takes; the node numbers the lines and marks folded continuations. Set mode to "img" to read a PNG/JPEG/WebP/GIF file as an image. node/workspace may be omitted when anchor is set.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      workspace: { type: 'string', description: 'Workspace alias; falls back to anchor' },
      path: {
        type: 'string',
        description: 'Relative path when workspace is set, absolute otherwise',
      },
      selector: {
        type: 'array',
        items: { type: 'string' },
        description: 'Line ranges, plus "raw" to suppress line numbers',
      },
      max_bytes: {
        type: 'integer',
        minimum: 1,
        description: 'Byte budget for the page; the node applies its own default when omitted',
      },
      mode: {
        type: 'string',
        enum: ['text', 'img'],
        description:
          'text reads one page of lines; img reads a PNG/JPEG/WebP/GIF file as an image attachment',
      },
    },
    required: ['path'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    assertPathShape(scope, args.path)
    return ctx.fs.read(scope, args.path, {
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.max_bytes === undefined ? {} : { maxBytes: args.max_bytes }),
      mode: args.mode ?? 'text',
    })
  },
}
