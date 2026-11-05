import { CoreError, type Json } from '#arcanist/domain/errors'
import type { RpcPort } from '#arcanist/ports/types'
import { textOutcome } from '#arcanist/render/text'
import { jobHandle } from '#arcanist/sources/job'
import type { ShellInput, ShellSource } from '#arcanist/sources/types'
import type { ToolOutcome } from '#arcanist/tools/outcome'

/**
 * Budget a foreground command gets when the caller names none (`docs/shell.md`).
 *
 * `shell.run` requires one on the wire: the node kills the command at its own
 * budget rather than inheriting the request deadline, so "no budget" is not a
 * state the protocol has.
 */
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000

interface ShellRunResult {
  readonly resolved_as?: string
  readonly exit_code?: number | null
  readonly signal?: string | null
  readonly stdout: string
  readonly stderr: string
}

interface ShellStartResult {
  readonly resolved_as: string
  readonly job_id: string
  readonly workdir: string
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
        const started = await rpc.request<ShellStartResult>(scope.node, 'shell.start', {
          command: input.command,
          workdir: input.workdir,
          ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
          ...(input.shell === undefined ? {} : { shell: input.shell }),
        })
        // The public id is the handle: `job_output` and `job_kill` are addressed
        // by it alone, so the node that owns the job travels in the same field
        // the node's own id occupied.
        const jobId = jobHandle(scope.node, started.job_id)
        return textOutcome({ ...started, job_id: jobId }, `started ${jobId}`)
      }

      if (input.command.trim().length === 0) {
        throw new CoreError('path_invalid', 'command is empty')
      }

      const result = await rpc.request<ShellRunResult>(scope.node, 'shell.run', {
        command: input.command,
        workdir: input.workdir,
        timeout_ms: input.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
        ...(input.shell === undefined ? {} : { shell: input.shell }),
      })
      return textOutcome(result as unknown as Json, render(result))
    },
  }
}
