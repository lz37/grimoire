import { DEFAULT_RESULT_BYTES, isSigilError, METHOD_SHELL_RUN, METHOD_SHELL_START } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isJson, isRecord } from '#arcanist/domain/json'
import {
  completeStoredBody,
  placeTarget,
  storedHint,
  storedPreview,
  storedReceipt,
} from '#arcanist/sources/result'
import { withProgram } from '#arcanist/tools/produced'

import type { Facts, ShellRunResult, ShellStartResult, SigilError } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { RegisterResult } from '#arcanist/sources/result'
import type { ShellInput, ShellSource } from '#arcanist/sources/types'
import type { Execution } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

/** The node's own word for what happened, without inventing a status. */
function renderStatus(facts: Facts): string {
  return facts.signal ?? `exit ${facts.exit_code ?? '?'}`
}

/** The honest half of an answer: what the tail is not showing. */
function renderFacts(facts: Facts, execution: Execution): string {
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
  if (execution.stored !== undefined || execution.storageError !== undefined) {
    const extent = facts.head_dropped
      ? `through logical line ${facts.total_lines}`
      : `${facts.total_lines} lines stored`
    notes.push(`${extent}; ${storedHint(execution)}`)
  }
  return notes.length === 0 ? '' : `\n${notes.join('\n')}`
}

function render(result: ShellRunResult, execution: Execution): string {
  const body = storedPreview(
    [result.tail.stdout, result.tail.stderr].filter(Boolean).join('\n'),
    execution,
  )
  const head = `[${renderStatus(result.facts)}]`
  return `${head}${body.length > 0 ? `\n${body}` : ''}${renderFacts(result.facts, execution)}`
}

/** `data.reason` values carrying a foreground result through `with_output`. */
const FAILURE_OUTPUT_REASONS: Readonly<Record<string, true>> = {
  wait_failed: true,
  command_timeout: true,
  deadline: true,
  output_too_large: true,
}

const READ_ONLY_NOTE = 'The operation ran. Recover only the result; do not repeat the operation.'

function isFacts(value: unknown): value is Facts {
  return (
    isRecord(value) &&
    typeof value['bytes_seen'] === 'number' &&
    typeof value['bytes_kept'] === 'number' &&
    typeof value['total_lines'] === 'number' &&
    typeof value['head_dropped'] === 'boolean' &&
    typeof value['partial_first_line'] === 'boolean' &&
    typeof value['source_complete'] === 'boolean'
  )
}

interface ShellFailureOutput {
  readonly id: string | null
  readonly stdout: string
  readonly stderr: string
  readonly facts: Facts
  readonly data: Readonly<Record<string, Json>>
}

/**
 * The structured half of an answered foreground shell failure.
 *
 * Only the node's own `with_output` shape is accepted: a failure that ran the
 * command carries both pipes, the facts and possibly the result id. A lost
 * transport's error body or an unrelated answered failure stays untouched.
 */
function failureOutput(error: SigilError): ShellFailureOutput | undefined {
  const raw = error.data
  if (!isRecord(raw) || !isJson(raw)) return undefined
  const reason = raw['reason']
  if (typeof reason !== 'string' || !Object.hasOwn(FAILURE_OUTPUT_REASONS, reason)) return undefined
  const stdout = raw['stdout']
  const stderr = raw['stderr']
  const id = raw['id']
  const facts = raw['facts']
  if (typeof stdout !== 'string' || typeof stderr !== 'string') return undefined
  if (id !== null && typeof id !== 'string') return undefined
  if (!isFacts(facts)) return undefined
  const { id: _id, ...data } = raw as Readonly<Record<string, Json>>
  return { id, stdout, stderr, facts, data }
}

function renderFailure(
  error: SigilError,
  output: ShellFailureOutput,
  execution: Execution,
): string {
  const body = storedPreview([output.stdout, output.stderr].filter(Boolean).join('\n'), execution)
  // Keep the terminal cause visible without duplicating the tail or exposing a provider id.
  const cause = { reason: output.data['reason'], timeout_ms: output.data['timeout_ms'] }
  const head = `${error.code}: ${error.message} (${JSON.stringify(cause)})`
  const recovery = execution.recovery === 'read_only' ? `\n${READ_ONLY_NOTE}` : ''
  return `${head}${body.length > 0 ? `\n${body}` : ''}${renderFacts(output.facts, execution)}${recovery}`
}

function failedRun(
  error: SigilError,
  output: ShellFailureOutput,
  target: string,
  scope: Scope,
  register?: RegisterResult,
): Produced {
  const receipt =
    output.id === null
      ? undefined
      : storedReceipt(register, scope, output.id, {
          createdMs:
            output.facts.created_s === undefined ? undefined : output.facts.created_s * 1000,
          bytes: output.facts.bytes_kept,
          lines: output.facts.total_lines,
          closed: true,
        })
  const execution: Execution = {
    target,
    ...receipt,
    ...(receipt?.stored === undefined ? {} : { recovery: 'read_only' }),
  }
  return {
    value: { code: error.code, message: error.message, data: output.data },
    execution,
    programReceipt: { facts: output.facts },
    isError: true,
    text: renderFailure(error, output, execution),
  }
}

export interface ShellChannel {
  readonly commands: { readonly channel: string; readonly names: readonly string[] }
  close(): void
}

/** Remote shell over `shell.run` / `shell.start`. */
export function shellSource(
  rpc: RpcPort,
  register?: RegisterResult,
  open?: (scope: Scope) => Promise<ShellChannel | undefined>,
): ShellSource {
  return {
    async run(scope, input: ShellInput): Promise<Produced> {
      if (input.command.trim().length === 0) throw new CoreError('path_invalid', 'command is empty')
      const target = placeTarget(scope)
      const channel = open && (await open(scope))
      const common = {
        command: input.command,
        ...(input.workdir === undefined ? {} : { workdir: input.workdir }),
        max_bytes: input.maxBytes ?? DEFAULT_RESULT_BYTES,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
        ...(input.shell === undefined ? {} : { shell: input.shell }),
        ...(channel === undefined ? {} : { commands: channel.commands }),
      }
      if (input.runInBackground === true) {
        let started: ShellStartResult
        try {
          started = await rpc.request<ShellStartResult>(scope.node, METHOD_SHELL_START, {
            ...common,
            ...(input.description === undefined ? {} : { description: input.description }),
          })
        } catch (error) {
          channel?.close()
          throw error
        }
        // After registration, the job (not this start request) owns the channel.
        const receipt = storedReceipt(
          register,
          scope,
          started.id,
          { bytes: 0, lines: 0, closed: false },
          ['-200'],
        )
        return {
          value: started,
          execution: { target, ...receipt },
          programReceipt: { job: started.id },
          text: `started ${started.id} (${started.resolved_as})\n${storedHint(receipt)}`,
        }
      }

      let result: ShellRunResult
      try {
        result = await rpc.request<ShellRunResult>(scope.node, METHOD_SHELL_RUN, {
          ...common,
          timeout_ms: input.timeoutMs,
        })
      } catch (error) {
        if (isSigilError(error) && error.delivery === 'answered') {
          const output = failureOutput(error)
          if (output !== undefined) return failedRun(error, output, target, scope, register)
        }
        throw error
      } finally {
        channel?.close()
      }
      return withProgram(result, (display, program) => {
        const { id, ...value } = display
        const execution: Execution =
          id === undefined
            ? { target }
            : {
                target,
                ...storedReceipt(register, scope, id, {
                  createdMs:
                    value.facts.created_s === undefined ? undefined : value.facts.created_s * 1000,
                  bytes: value.facts.bytes_kept,
                  lines: value.facts.total_lines,
                  closed: true,
                }),
              }
        // Shell's capture and storage read the same bytes from both pipes. A
        // stdout-only return cannot represent a body that also has stderr.
        const raw =
          execution.stored !== undefined &&
          completeStoredBody(value.facts) &&
          program?.status === 'complete' &&
          isRecord(program.value)
            ? program.value
            : undefined
        const body = raw?.stderr === '' && typeof raw.stdout === 'string' ? raw.stdout : undefined
        return {
          value: value as Json,
          text: render(display, execution),
          execution,
          programReceipt: { facts: value.facts, ...(body === undefined ? {} : { body }) },
        }
      })
    },
  }
}
