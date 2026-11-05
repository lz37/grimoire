import { CoreError, type Json } from '#arcanist/domain/errors'
import type { RpcPort } from '#arcanist/ports/types'
import { textOutcome } from '#arcanist/render/text'
import type { ShellInput, ShellSource } from '#arcanist/sources/types'
import type { ToolOutcome } from '#arcanist/tools/outcome'

interface ShellRunResult {
  readonly resolved_as?: string
  readonly exit_code?: number | null
  readonly signal?: string | null
  readonly stdout: string
  readonly stderr: string
}

function render(result: ShellRunResult): string {
  const status = result.signal ?? `exit ${result.exit_code ?? '?'}`
  const body = [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n')
  return `[${status}]${body.length > 0 ? `\n${body}` : ''}`
}

/** Remote shell over `shell.run` / `shell.start`. */
export function shellSource(rpc: RpcPort): ShellSource {
  return {
    async run(scope, input: ShellInput): Promise<ToolOutcome> {
      if (input.runInBackground === true) {
        const started = await rpc.request<{ job: string }>(scope.node, 'shell.start', {
          command: input.command,
          workdir: input.workdir,
          ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
          ...(input.shell === undefined ? {} : { shell: input.shell }),
        })
        return textOutcome(started, `started ${started.job}`)
      }

      if (input.command.trim().length === 0) {
        throw new CoreError('path_invalid', 'command is empty')
      }

      const result = await rpc.request<ShellRunResult>(scope.node, 'shell.run', {
        command: input.command,
        workdir: input.workdir,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
        ...(input.shell === undefined ? {} : { shell: input.shell }),
      })
      return textOutcome(result as unknown as Json, render(result))
    },
  }
}
