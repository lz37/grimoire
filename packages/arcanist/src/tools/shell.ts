import { assertPathShape } from '#arcanist/domain/path'
import { requiredScope } from '#arcanist/tools/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface ShellArgs {
  readonly node?: string
  readonly workspace?: string
  readonly workdir: string
  readonly command: string
  readonly description?: string
  readonly shell?: string
  readonly run_in_background?: boolean
  readonly timeout?: number
}

/** `shell` runs one command in a fresh shell on a node. */
export const shellTool: ToolSpec<ShellArgs> = {
  name: 'shell',
  description:
    'Run one command in a fresh shell. workdir is relative when workspace is set, absolute otherwise.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      workdir: { type: 'string' },
      command: { type: 'string' },
      description: {
        type: 'string',
        description: 'Short human-readable command summary for tool cards and job listings',
      },
      shell: { type: 'string' },
      run_in_background: { type: 'boolean' },
      timeout: {
        type: 'integer',
        minimum: 1,
        description: 'Foreground budget in milliseconds; the node kills the command at it',
      },
    },
    required: ['workdir', 'command'],
  },
  async execute(args, ctx) {
    const scope = requiredScope(args, ctx)
    assertPathShape(scope, args.workdir)
    return ctx.shell.run(scope, {
      workdir: args.workdir,
      command: args.command,
      description: args.description,
      shell: args.shell,
      runInBackground: args.run_in_background ?? false,
      timeoutMs: args.timeout,
    })
  },
}
