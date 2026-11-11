import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector, selectorPropertyForActions } from '#arcanist/selection/schema'
import { requiredScope } from '#arcanist/tools/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface ResultArgs {
  readonly node?: string
  readonly workspace?: string
  readonly id?: string
  readonly selector?: readonly string[]
  readonly max_bytes?: number
}

/**
 * `result` reads a stored result, or lists the ones this caller still has.
 *
 * The id is the name `shell` or `shell.start` answered with. `selector` is the
 * same token list a file read takes (`"100-200"`, `"-100"`, `"100+20"`, `"raw"`),
 * and the node renders the page: numbering, folded continuations and the cut all
 * happen there, so nothing here parses a range.
 */
export const resultTool: ToolSpec<ResultArgs> = {
  name: 'result',
  description:
    'Read a stored result by the id shell returned, or list the stored results on a node. selector is a list of line ranges ("100-200", "-100", "100+20") plus optional "raw".',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      workspace: { type: 'string' },
      id: { type: 'string', description: 'Result id from shell, shell.start or job' },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['result.read'],
        READ_CAPABILITIES['result.list'],
      ]),
      max_bytes: { type: 'integer', minimum: 1 },
    },
  },
  async execute(args, ctx) {
    const scope = requiredScope(args, ctx)
    if (args.id === undefined) {
      assertSelector(READ_CAPABILITIES['result.list'], args.selector)
      return ctx.results.list(scope, args.selector)
    }
    assertSelector(READ_CAPABILITIES['result.read'], args.selector)
    return ctx.results.read(scope, args.id, {
      selector: args.selector,
      maxBytes: args.max_bytes,
    })
  },
}
