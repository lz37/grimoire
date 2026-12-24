import { storedHint, storedPreview } from 'arcanist'
import { describeError } from 'sigil'

import { PROGRAM_INLINE_BYTES, storeProgramOutput } from '#dsh-grimoire/result/index'

import type { Arcanist, CallContext, Execution, Json, Produced, ProgramRequest } from 'arcanist'
import type { Facts, ShellRunResult } from 'sigil'

import type { KernelReply } from '#dsh-grimoire/kernel/worker'
import type { ForegroundResultStream, HostResultProvider } from '#dsh-grimoire/result/index'

const MAX_RECEIPTS = 16

function render(value: Json): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** Only operation receipts can supply a continuation, never guest-returned fields. */
export class RunReceipts {
  readonly #core: Arcanist
  readonly #provider?: HostResultProvider
  readonly #call: CallContext
  readonly #receipts: string[] = []
  #omitted = 0
  #calls = 0
  #failed = 0
  #reusable?: { text: string; execution: Execution }
  #stream?: ForegroundResultStream
  #received = 0
  #prefix = ''

  constructor(core: Arcanist, call: CallContext, provider?: HostResultProvider) {
    this.#core = core
    this.#call = call
    this.#provider = provider
  }

  rejected(): void {
    this.#calls++
    this.#failed++
  }

  observe(request: ProgramRequest, output: Produced): void {
    this.#calls++
    if (output.isError || (output.program && output.program.status !== 'complete')) this.#failed++
    const { execution, value } = output
    if (!execution) return
    // A returned single stream already stored at the producer needs no second copy.
    // Keep at most one complete payload, never the whole sequence of replies.
    if (execution.stored && output.program?.status === 'complete') {
      const raw = output.program.value
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const shell = request.method === 'shell' && !request.args.run_in_background
        const facts = shell ? (value as ShellRunResult).facts : execution.facts
        const block =
          Array.isArray(raw.content) && raw.content.length === 1 ? raw.content[0] : undefined
        const text = shell
          ? raw.stderr
            ? undefined
            : raw.stdout
          : block && typeof block === 'object' && !Array.isArray(block) && block.type === 'text'
            ? block.text
            : undefined
        if (
          typeof text === 'string' &&
          facts?.source_complete &&
          !facts.head_dropped &&
          !facts.partial_first_line &&
          facts.bytes_kept > PROGRAM_INLINE_BYTES &&
          facts.bytes_kept === Buffer.byteLength(text)
        )
          this.#reusable = { text, execution }
      }
    }
    const job =
      request.method === 'shell' &&
      request.args.run_in_background === true &&
      !output.isError &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      typeof value.id === 'string'
        ? ` job ${value.id}`
        : ''
    const details: string[] = []
    if (execution.stored || execution.storageError) details.push(storedHint(execution))
    if (execution.recovery && execution.recovery !== 'not_dispatched')
      details.push(`recovery: ${execution.recovery}`)
    const facts =
      execution.facts ??
      (request.method !== 'shell'
        ? undefined
        : output.isError
          ? (value as { data?: { facts?: Facts } }).data?.facts
          : (value as ShellRunResult).facts)
    if (facts?.head_dropped) details.push('head dropped')
    if (facts?.partial_first_line) details.push('partial first line')
    if (facts?.source_complete === false || facts?.incomplete_reason)
      details.push(`incomplete: ${facts.incomplete_reason ?? 'source stopped'}`)
    if (output.program && output.program.status !== 'complete')
      details.push(output.program.reason ?? output.program.status)
    if (!job && !details.length) return
    const line = `${execution.target} ${request.method}${job}: ${details.join('; ')}`
    if (this.#receipts.length === MAX_RECEIPTS) {
      this.#receipts.shift()
      this.#omitted++
    }
    this.#receipts.push(line)
  }

  /** Large returns cross the process boundary in chunks; retain only a preview in JS. */
  append(text: string): void {
    const bytes = Buffer.from(text)
    const first = !this.#received
    if (this.#received < PROGRAM_INLINE_BYTES) this.#prefix += text
    this.#received += bytes.length
    try {
      if (first) this.#stream = this.#provider?.foreground(this.#call.agentId, PROGRAM_INLINE_BYTES)
      this.#stream?.write(bytes)
    } catch (error) {
      this.#stream?.release()
      this.#stream = undefined
      this.#call.log(`code_mode: output stream failed: ${describeError(error)}`)
    }
  }

  #publish(text: string, complete: boolean): Execution | undefined {
    const bytes = this.#received || Buffer.byteLength(text)
    if (!this.#received && bytes <= PROGRAM_INLINE_BYTES) return undefined
    const target = 'code_mode'
    if (this.#provider && (!this.#received || this.#stream)) {
      try {
        const body = storeProgramOutput(
          this.#provider,
          this.#call.agentId,
          this.#stream ?? text,
          complete,
        )
        if (!body) return { target, storageError: 'result_unavailable', recovery: 'read_only' }
        const path = this.#core.registerProgramResult(this.#call.agentId, body.id, body)
        if (path)
          return {
            target,
            stored: { target: 'result', path, selector: [body.head_dropped ? '-200' : '1-200'] },
            facts: {
              bytes_seen: bytes,
              bytes_kept: body.bytes,
              total_lines: body.lines,
              source_complete: body.source_complete,
              head_dropped: body.head_dropped,
              partial_first_line: body.partial_first_line,
              ...(body.incomplete_reason === undefined
                ? {}
                : { incomplete_reason: body.incomplete_reason }),
            },
          }
      } catch (error) {
        this.#call.log(`code_mode: unable to store output: ${describeError(error)}`)
      }
    }
    return { target, storageError: 'result_unavailable', recovery: 'read_only' }
  }

  finish(reply: KernelReply): Produced {
    const { error, pending, failed, withdrawn } = reply
    const value = error
      ? {
          code: error.code,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        }
      : (reply.value ?? null)
    const lines: string[] = []
    const settled = reply.settled
    const cause = settled ? settled.error : error
    const body = this.#received
      ? this.#prefix
      : cause
        ? `${cause.code}: ${cause.message}${cause.data === undefined ? '' : `\n${render(cause.data)}`}`
        : render(settled ? (settled.value ?? null) : value)
    const complete = !this.#received || !!(settled ?? reply).streamed
    if (settled && error) lines.push(`During drain: ${error.code}: ${error.message}`)
    else if (!complete && error) lines.push(`Output interrupted: ${error.code}: ${error.message}`)
    if (error && this.#calls)
      lines.push(
        `${this.#calls} tool calls settled; ${this.#failed} failed or incomplete. Do not replay side effects.`,
      )
    if (pending || withdrawn) {
      lines.push(
        `At return: ${pending ?? 0} outstanding (${failed ?? 0} failed); ${withdrawn ?? 0} queued calls not started.`,
      )
    }
    if (this.#omitted)
      lines.push(
        `${this.#omitted} earlier receipts omitted; use read({target:"result",path:"."}) or job_ls.`,
      )
    lines.push(...this.#receipts)
    const suffix = lines.length ? `\n${lines.join('\n')}` : ''
    const reuse =
      !error && !this.#received && this.#reusable?.text === body
        ? this.#reusable.execution
        : undefined
    const execution = reuse ?? this.#publish(body, complete)
    if (!execution) return { value, text: body + suffix, ...(error && { isError: true }) }
    const note =
      (execution.facts?.head_dropped ? 'head dropped; ' : '') +
      (execution.facts?.incomplete_reason
        ? `incomplete: ${execution.facts.incomplete_reason}; `
        : '')
    const hint =
      reuse && suffix.includes(storedHint(reuse)) ? '' : `\n${note}${storedHint(execution)}`
    const preview = storedPreview(
      body,
      execution,
      'first-page',
      PROGRAM_INLINE_BYTES - Buffer.byteLength(suffix),
    )
    return {
      value: error
        ? { code: error.code, stored: !!execution.stored }
        : { stored: !!execution.stored },
      text: preview + hint + suffix,
      execution,
      ...(error && { isError: true }),
    }
  }
}
