import { assertPathShape } from '#arcanist/domain/path'
import { resolveScope } from '#arcanist/domain/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { imageTransform, parseImageSelector } from '#arcanist/selection/core'
import { selectorPropertyForActions } from '#arcanist/selection/schema'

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
    'Read a file or list a directory on a node. selector is a list of logical line ranges ("100-200", "-100", "100+20"), folded ranges ("folded:1-2000"), or "raw", the same grammar result takes; omit it for folded:1-2000, do not mix coordinates, and do not pair raw with folded. The node numbers the lines and marks folded continuations. Set mode to "img", or pass one image token ("img", "img:rect=X,Y,W,H", or "img:scale=R"), to read a PNG/JPEG/WebP/GIF file as an image. node/workspace may be omitted when anchor is set.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      workspace: { type: 'string', description: 'Workspace alias; falls back to anchor' },
      path: {
        type: 'string',
        description: 'Relative path when workspace is set, absolute otherwise',
      },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['read.text'],
        READ_CAPABILITIES['read.directory'],
      ]),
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
    // An image token decides the read: `img`, `img:rect=...` or `img:scale=...`
    // is an attachment, and the core refuses a text token mixed with one. An
    // explicit img mode without a token still has to be an image-shaped
    // selector, so the same core refuses a text window there.
    const selection = parseImageSelector(args.selector)
    const mode = selection.image ? 'img' : (args.mode ?? 'text')
    if (mode === 'img' && !selection.image) imageTransform(args.selector)
    return ctx.fs.read(scope, args.path, {
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.max_bytes === undefined ? {} : { maxBytes: args.max_bytes }),
      mode,
    })
  },
}
