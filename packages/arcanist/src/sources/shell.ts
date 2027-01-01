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
import { receiptHistory } from '#arcanist/tools/history'
import { programOf, withProgram } from '#arcanist/tools/produced'

import type { Facts, ShellRunResult, ShellStartResult, ShellState, SigilError } from 'sigil'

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

function renderSession(session?: ShellState, lost?: string, oneShot = false): string {
  const reset = session?.reset ?? lost
  const notice =
    reset === undefined
      ? ''
      : `\nShell state lost (${reset}); previous directory, variables, functions and aliases are gone.`
  if (session !== undefined) return `${notice}\nShell cwd: ${JSON.stringify(session.workdir)}`
  return oneShot ? `${notice}\nShell state is not retained on this node/interpreter.` : notice
}

function shellState(value: unknown): ShellState | undefined {
  if (!isRecord(value) || typeof value.workdir !== 'string') return undefined
  return {
    workdir: value.workdir,
    ...(typeof value.reset === 'string' ? { reset: value.reset } : {}),
  }
}

/** Node state is already in bounded program data. Overlay only a loss the host observed. */
function withHostReset(result: ShellRunResult, reset: string, budget?: number): ShellRunResult {
  if (result.session?.reset !== undefined) return result
  const session = result.session === undefined ? undefined : { ...result.session, reset }
  const program = result.program
  const data = isRecord(program?.value)
    ? { ...program.value, ...(session === undefined ? { session_reset: reset } : { session }) }
    : undefined
  const measured = data !== undefined && isJson(data) ? programOf(data, budget) : undefined
  return {
    ...result,
    ...(session === undefined ? {} : { session }),
    ...(measured === undefined
      ? {}
      : {
          program:
            measured.status === 'complete' && program?.status === 'partial'
              ? { ...measured, status: 'partial', reason: program.reason }
              : measured,
        }),
  }
}

function render(
  result: ShellRunResult,
  execution: Execution,
  fresh: boolean,
  reset?: string,
): string {
  const body = storedPreview(
    [result.tail.stdout, result.tail.stderr].filter(Boolean).join('\n'),
    execution,
  )
  const head = `[${renderStatus(result.facts)}]`
  return `${head}${body.length > 0 ? `\n${body}` : ''}${renderFacts(result.facts, execution)}${renderSession(result.session, reset, !fresh)}`
}

/** `data.reason` values carrying a foreground result through `with_output`. */
const FAILURE_OUTPUT_REASONS: Readonly<Record<string, true>> = {
  wait_failed: true,
  command_timeout: true,
  cancelled: true,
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
  reset: string | undefined,
): string {
  const body = storedPreview([output.stdout, output.stderr].filter(Boolean).join('\n'), execution)
  // Keep the terminal cause visible without duplicating the tail or exposing a provider id.
  const cause = { reason: output.data['reason'], timeout_ms: output.data['timeout_ms'] }
  const head = `${error.code}: ${error.message} (${JSON.stringify(cause)})`
  const recovery = execution.recovery === 'read_only' ? `\n${READ_ONLY_NOTE}` : ''
  return `${head}${body.length > 0 ? `\n${body}` : ''}${renderFacts(output.facts, execution)}${renderSession(shellState(output.data.session), reset)}${recovery}`
}

function failedRun(
  error: SigilError,
  output: ShellFailureOutput,
  target: string,
  scope: Scope,
  register: RegisterResult | undefined,
  reset: string | undefined,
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
  const history = receiptHistory(receipt, false, true)
  return {
    value: { code: error.code, message: error.message, data: output.data },
    execution,
    ...(history === undefined ? {} : { history }),
    programReceipt: { facts: output.facts },
    isError: true,
    text: renderFailure(error, output, execution, reset),
  }
}

export interface ShellChannel {
  readonly commands: { readonly channel: string; readonly names: readonly string[] }
  /** Transfer a successfully admitted command channel to its registered job. */
  bindJob?(id: string): void
  close(): void
}

interface ShellSourceOptions {
  readonly open?: (scope: Scope, background: boolean) => Promise<ShellChannel | undefined>
  readonly reset?: () => string | undefined
  readonly programBytes?: number
}

/** Remote shell over `shell.run` / `shell.start`. */
export function shellSource(
  rpc: RpcPort,
  register?: RegisterResult,
  options: ShellSourceOptions = {},
): ShellSource {
  return {
    async run(scope, input: ShellInput): Promise<Produced> {
      if (input.command.trim().length === 0) throw new CoreError('path_invalid', 'command is empty')
      const target = placeTarget(scope)
      const background = input.runInBackground === true
      const channel = options.open === undefined ? undefined : await options.open(scope, background)
      const common = {
        command: input.command,
        ...(input.workdir === undefined ? {} : { workdir: input.workdir }),
        max_bytes: input.maxBytes ?? DEFAULT_RESULT_BYTES,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
        ...(input.shell === undefined ? {} : { shell: input.shell }),
        ...(channel === undefined ? {} : { commands: channel.commands }),
      }
      const admitted = (started: ShellStartResult): Produced => {
        // After registration, the job (not this start request) owns the channel.
        channel?.bindJob?.(started.id)
        const receipt = storedReceipt(
          register,
          scope,
          started.id,
          { bytes: 0, lines: 0, closed: false },
          ['-200'],
        )
        const history = receiptHistory(receipt, false)
        return {
          value: { ...started, target },
          execution: { target, ...receipt },
          ...(history === undefined ? {} : { history }),
          programReceipt: { job: started.id },
          text: `started ${started.id} (${started.resolved_as})\njob: ${JSON.stringify({ target, id: started.id })}\n${storedHint(receipt)}`,
        }
      }
      if (background) {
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
        return admitted(started)
      }

      let result: ShellRunResult
      let registered = false
      try {
        const answer = await rpc.request<ShellRunResult | ShellStartResult>(
          scope.node,
          METHOD_SHELL_RUN,
          {
            ...common,
            timeout_ms: input.timeoutMs,
          },
        )
        if (!('facts' in answer)) {
          registered = true
          return admitted(answer)
        }
        result = answer
      } catch (error) {
        if (isSigilError(error) && error.delivery === 'answered') {
          const output = failureOutput(error)
          if (output !== undefined)
            return failedRun(error, output, target, scope, register, options.reset?.())
        }
        throw error
      } finally {
        if (!registered) channel?.close()
      }
      const reset = options.reset?.()
      if (reset !== undefined) result = withHostReset(result, reset, options.programBytes)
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
        const history = receiptHistory(
          execution,
          completeStoredBody(value.facts) && execution.storageError === undefined,
        )
        return {
          value: value as Json,
          text: render(display, execution, input.fresh === true, reset),
          execution,
          ...(history === undefined ? {} : { history }),
          programReceipt: { facts: value.facts, ...(body === undefined ? {} : { body }) },
        }
      })
    },
  }
}
