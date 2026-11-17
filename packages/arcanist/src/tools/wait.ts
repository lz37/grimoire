import { MAX_WAIT_TIMEOUT_MS, settleWait, waitRequestOf } from '#arcanist/operations/wait'

import type { ToolSpec } from '#arcanist/tools/spec'

interface WaitJobArg {
  readonly target?: string
  readonly id: string
}

interface WaitArgs {
  readonly jobs?: readonly WaitJobArg[]
  readonly subagents?: readonly string[]
  readonly mode?: 'all' | 'any'
  readonly timeout?: number
}

/**
 * `wait` blocks for background jobs and subagents until any message arrives.
 *
 * Both references are optional so a caller may wait on either family alone;
 * the operation layer requires at least one, applies `all` and 30 seconds by
 * default, and authorizes every job target before the port sees it. The answer
 * carries state only: job output stays a stored result and a subagent's final
 * text belongs to its completion message.
 */
export const waitTool: ToolSpec<WaitArgs> = {
  name: 'wait',
  description:
    'Wait for background jobs and subagents until any message or advisory arrives. mode all waits until every reference is terminal; any returns on the first terminal reference. Timeout, interruption, or cancellation returns pending references without cancelling the work.',
  parameters: {
    type: 'object',
    properties: {
      jobs: {
        type: 'array',
        description:
          'Jobs to wait for, on any mix of node and workspace targets; each target is resolved independently',
        items: {
          type: 'object',
          additionalProperties: false,
          description:
            'A background job reference returned by `shell` with run_in_background or `job_ls`',
          properties: {
            target: {
              type: 'string',
              description: 'Target: node:<node>, ws:<workspace>, or the caller default',
            },
            id: { type: 'string', description: 'Job id returned by shell or job_ls' },
          },
          required: ['id'],
        },
      },
      subagents: {
        type: 'array',
        description: 'Subagent ids returned by subagent; may be combined with jobs in one wait',
        items: { type: 'string' },
      },
      mode: {
        type: 'string',
        enum: ['all', 'any'],
        description:
          'all (default): wait until every reference is terminal; any: return on the first terminal reference; any incoming message or advisory returns early',
      },
      timeout: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_WAIT_TIMEOUT_MS,
        description:
          'Maximum wait in milliseconds; defaults to 30000 and is capped at 600000. Timeout, interruption, or cancellation returns pending references without stopping the work',
      },
    },
  },
  async execute(args, ctx) {
    return settleWait(waitRequestOf(args), ctx)
  },
}
