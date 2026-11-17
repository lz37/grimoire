import { DEFAULT_RESULT_BYTES, METHOD_SHELL_RUN, METHOD_SHELL_START } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'

import type { Facts, ShellRunResult, ShellStartResult } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { ShellInput, ShellSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/**
 * Budget a foreground command gets when the caller names none (`docs/shell.md`).
 *
 * `shell.run` requires one on the wire: the node kills the command at its own
 * budget rather than inheriting the request deadline, so "no budget" is not a
 * state the protocol has.
 */
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000

/** The node's own word for what happened, without inventing a status. */
function renderStatus(facts: Facts): string {
  return facts.signal ?? `exit ${facts.exit_code ?? '?'}`
}

/** The public `target` spelling for one resolved scope. */
function targetOf(scope: { readonly node: string; readonly workspace?: string }): string {
  return scope.workspace === undefined ? `node:${scope.node}` : `ws:${scope.workspace}`
}

/** The honest half of an answer: what the tail is not showing. */
function renderFacts(facts: Facts, id: string | undefined, target: string): string {
  const notes: string[] = []
  if (facts.head_dropped) {
    notes.push('the head was dropped to stay within the retention budget')
  }
  if (facts.partial_first_line) {
    notes.push('the first line is only its tail')
  }
  if (facts.incomplete_reason !== undefined) {
    notes.push(`incomplete (${facts.incomplete_reason})`)
  }
  if (id !== undefined) {
    const selector = facts.total_lines > 200 ? '-200' : `1-${Math.max(facts.total_lines, 1)}`
    notes.push(
      `${facts.total_lines} lines stored; read with result_read { target: ${JSON.stringify(target)}, id: ${JSON.stringify(id)}, selector: ["${selector}"] }`,
    )
  }
  return notes.length === 0 ? '' : `\n${notes.join('\n')}`
}

function render(result: ShellRunResult, target: string): string {
  const body = [result.tail.stdout, result.tail.stderr].filter((part) => part.length > 0).join('\n')
  const head = `[${renderStatus(result.facts)}]`
  return `${head}${body.length > 0 ? `\n${body}` : ''}${renderFacts(result.facts, result.id, target)}`
}

/** Remote shell over `shell.run` / `shell.start`. */
export function shellSource(rpc: RpcPort): ShellSource {
  return {
    async run(scope, input: ShellInput): Promise<Produced> {
      const maxBytes = input.maxBytes ?? DEFAULT_RESULT_BYTES
      if (input.runInBackground === true) {
        const started = await rpc.request<ShellStartResult>(scope.node, METHOD_SHELL_START, {
          command: input.command,
          workdir: input.workdir,
          max_bytes: maxBytes,
          ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
          ...(input.shell === undefined ? {} : { shell: input.shell }),
          // A description is job metadata; only the start form has a job to
          // attach it to, so a foreground run never sends it.
          ...(input.description === undefined ? {} : { description: input.description }),
        })
        // The id is the job's result: `job` lists it, `result` pages it, and
        // `job_finished` announces it. There is nothing else to copy.
        return textProduced(
          started,
          `started ${started.id} (${started.resolved_as})\nread with result_read { target: ${JSON.stringify(targetOf(scope))}, id: ${JSON.stringify(started.id)}, selector: ["-200"] }`,
        )
      }

      if (input.command.trim().length === 0) {
        throw new CoreError('path_invalid', 'command is empty')
      }

      const result = await rpc.request<ShellRunResult>(scope.node, METHOD_SHELL_RUN, {
        command: input.command,
        workdir: input.workdir,
        timeout_ms: input.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
        max_bytes: maxBytes,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
        ...(input.shell === undefined ? {} : { shell: input.shell }),
      })
      return textProduced(result, render(result, targetOf(scope)))
    },
  }
}
