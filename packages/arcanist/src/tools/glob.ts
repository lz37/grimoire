import { assertPathShape } from '#arcanist/domain/path'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector, selectorProperty } from '#arcanist/selection/schema'
import { requiredScope } from '#arcanist/tools/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface GlobArgs {
  readonly node?: string
  readonly workspace?: string
  readonly path: string
  readonly pattern: string
  readonly selector?: readonly string[]
}

/** `glob` lists matching paths under one directory. */
export const globTool: ToolSpec<GlobArgs> = {
  name: 'glob',
  description: 'List paths matching a glob under one directory.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      pattern: { type: 'string' },
      selector: selectorProperty(READ_CAPABILITIES.glob),
    },
    required: ['path', 'pattern'],
  },
  async execute(args, ctx) {
    const scope = requiredScope(args, ctx)
    assertPathShape(scope, args.path)
    assertSelector(READ_CAPABILITIES.glob, args.selector)
    return ctx.fs.glob(scope, args.path, args.pattern, args.selector)
  },
}
