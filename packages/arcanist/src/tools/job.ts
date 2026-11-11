import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertNoSelector, assertSelector, selectorProperty } from '#arcanist/selection/schema'
import { requiredScope } from '#arcanist/tools/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface JobArgs {
  readonly node?: string
  readonly workspace?: string
  readonly action: 'list' | 'kill'
  readonly id?: string
  readonly selector?: readonly string[]
}

/**
 * `job` is the whole job surface: list what runs, or stop one.
 *
 * Output is not a job question any more. A background job's result is a stored
 * file with an id, so it is read with `result { node, id, selector }` — the same
 * call a foreground result past its budget uses.
 */
export const jobTool: ToolSpec<JobArgs> = {
  name: 'job',
  description:
    'List background jobs on a node, or kill one by the id shell returned. Read a job output with result { node, id, selector }.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: 'Node alias; falls back to anchor' },
      workspace: { type: 'string' },
      action: { type: 'string', enum: ['list', 'kill'] },
      id: { type: 'string', description: 'Job id from shell or job list' },
      selector: selectorProperty(READ_CAPABILITIES['job.list']),
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    const scope = requiredScope(args, ctx)
    if (args.action === 'list') {
      assertSelector(READ_CAPABILITIES['job.list'], args.selector)
      return ctx.job.list(scope, args.selector)
    }
    assertNoSelector('job.kill', args.selector)
    if (args.id === undefined) {
      throw new CoreError('target_required', 'job { action: "kill" } needs an id')
    }
    return ctx.job.kill({ node: scope.node, id: args.id })
  },
}
