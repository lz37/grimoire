import { MAX_PROGRAM_BYTES } from 'sigil'

import {
  completeStoredBody,
  programOutputReceipt,
  storedHint,
  storedPreview,
} from '#arcanist/sources/result'
import { receiptHistory } from '#arcanist/tools/history'

import type { Json } from '#arcanist/domain/errors'
import type { ProgramResultPublication } from '#arcanist/sources/result'
import type { Execution, ToolHistory } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

const MAX_RECEIPTS = 16

interface ProgramSettlement {
  readonly value?: Json
  readonly error?: { readonly code: string; readonly message: string; readonly data?: Json }
  readonly streamed?: boolean
}

interface ProgramReply extends ProgramSettlement {
  readonly settled?: ProgramSettlement
  readonly pending?: number
  readonly failed?: number
  readonly withdrawn?: number
}

interface OperationReceipt {
  readonly label: string
  readonly result?: Pick<Execution, 'stored' | 'storageError'>
  readonly notes: string
}

/** One run's trusted producer receipts, independent of the guest's returned value. */
export class ProgramRunReceipts {
  readonly #inlineBytes: number
  readonly #canReuse: (path: string) => boolean
  readonly #receipts: OperationReceipt[] = []
  #omitted = 0
  #calls = 0
  #failed = 0
  #candidateBytes = 0
  // A null entry is ambiguous; a null map means completeness of the evidence was lost.
  #candidates?: Map<
    string,
    { readonly execution: Execution; readonly history?: ToolHistory } | null
  > | null

  constructor(inlineBytes: number, canReuse: (path: string) => boolean) {
    this.#inlineBytes = inlineBytes
    this.#canReuse = canReuse
  }

  #remember(body: string, execution: Execution, history?: ToolHistory): void {
    const candidates = this.#candidates
    if (candidates === null) return
    if (candidates?.has(body)) {
      candidates.set(body, null)
      return
    }
    const bytes = Buffer.byteLength(body)
    if (bytes <= this.#inlineBytes) return
    if (candidates?.size === MAX_RECEIPTS || this.#candidateBytes + bytes > MAX_PROGRAM_BYTES) {
      // Eviction could hide the competing origin of a subsequent equal body.
      this.#candidates = null
      return
    }
    this.#candidateBytes += bytes
    const active = (this.#candidates ??= new Map())
    active.set(body, { execution, ...(history === undefined ? {} : { history }) })
  }

  rejected(): void {
    this.#calls++
    this.#failed++
  }

  observe(method: string, output: Produced): void {
    const { execution, program, programReceipt } = output
    const incomplete = program !== undefined && program.status !== 'complete' ? program : undefined
    this.#calls++
    if (output.isError || incomplete) this.#failed++
    if (execution === undefined && programReceipt?.job === undefined) return

    // A later aggregate byte limit can replace program data without undoing the
    // producer's receipt. That receipt is still readable, but not reusable here.
    const body = programReceipt?.body
    if (body !== undefined && program?.status === 'complete' && execution?.stored !== undefined)
      this.#remember(body, execution, output.history)

    const job = programReceipt?.job
    const result = execution?.stored || execution?.storageError ? execution : undefined
    const details: string[] = []
    if (execution?.recovery && execution.recovery !== 'not_dispatched')
      details.push(`recovery: ${execution.recovery}`)
    const facts = execution?.facts ?? programReceipt?.facts
    if (facts?.head_dropped) details.push('head dropped')
    if (facts?.partial_first_line) details.push('partial first line')
    if (facts?.source_complete === false || facts?.incomplete_reason)
      details.push(`incomplete: ${facts.incomplete_reason ?? 'source stopped'}`)
    if (incomplete) details.push(incomplete.reason ?? incomplete.status)
    if (job === undefined && result === undefined && details.length === 0) return
    if (this.#receipts.length === MAX_RECEIPTS) {
      this.#receipts.shift()
      this.#omitted++
    }
    this.#receipts.push({
      label: `${execution ? execution.target + ' ' : ''}${method}${job === undefined ? '' : ` job ${job}`}`,
      result,
      notes: details.join('; '),
    })
  }

  finish(
    reply: ProgramReply,
    stream: { readonly prefix: string; readonly bytes: number } | undefined,
    publish: (text: string, complete: boolean) => ProgramResultPublication | undefined,
  ): Produced {
    const { error, pending, failed, withdrawn, settled } = reply
    const value = error
      ? {
          code: error.code,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        }
      : (reply.value ?? null)
    const lines: string[] = []
    let body = stream?.prefix
    if (body === undefined) {
      const cause = settled ? settled.error : error
      if (cause === undefined) {
        const raw = settled ? (settled.value ?? null) : value
        body = typeof raw === 'string' ? raw : JSON.stringify(raw)
      } else {
        const { code, message, data } = cause
        const detail =
          data === undefined ? '' : `\n${typeof data === 'string' ? data : JSON.stringify(data)}`
        body = `${code}: ${message}${detail}`
      }
    }
    const complete = stream === undefined || (settled ?? reply).streamed === true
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
    // Match the returned string itself, not JSON that only renders the same way.
    const candidate =
      error === undefined &&
      stream === undefined &&
      typeof value === 'string' &&
      value.length <= MAX_PROGRAM_BYTES
        ? this.#candidates?.get(value)
        : undefined
    this.#candidates = null
    const path = candidate?.execution.stored?.path
    const reuse = candidate && path !== undefined && this.#canReuse(path) ? candidate : undefined
    const stale = reuse === undefined ? path : undefined
    for (const { label, result, notes } of this.#receipts) {
      let hint = ''
      if (result !== undefined) {
        const stored = result.stored?.path
        hint =
          stored !== undefined && stored === stale
            ? 'stored result not currently readable'
            : storedHint(result)
      }
      lines.push(`${label}: ${hint}${hint && notes ? '; ' : ''}${notes}`)
    }
    const suffix = lines.length ? `\n${lines.join('\n')}` : ''
    const errored = error !== undefined
    // The main receipt covers only the body, not the nested receipts or drain state.
    const protect = lines.length > 0 || !complete
    const historyFor = (owner: Pick<Execution, 'stored'> | undefined, whole: boolean) => {
      const history = receiptHistory(owner, whole, errored)
      return protect ? { ...history, protect: true } : history
    }
    let execution = reuse?.execution
    if (execution === undefined) {
      const bytes = stream?.bytes ?? Buffer.byteLength(body)
      if (stream === undefined && bytes <= this.#inlineBytes) {
        const history = historyFor(undefined, complete && !pending && !withdrawn)
        return {
          value,
          text: body + suffix,
          ...(history === undefined ? {} : { history }),
          ...(error && { isError: true }),
        }
      }
      execution = programOutputReceipt(bytes, publish(body, complete))
    }
    const bodyComplete =
      reuse !== undefined
        ? (reuse.history?.complete ??
          (execution.facts !== undefined && completeStoredBody(execution.facts)))
        : execution.facts !== undefined && completeStoredBody(execution.facts)
    const whole = complete && bodyComplete && !pending && !withdrawn
    const history = historyFor(execution, whole)
    const note =
      (execution.facts?.head_dropped ? 'head dropped; ' : '') +
      (execution.facts?.incomplete_reason
        ? `incomplete: ${execution.facts.incomplete_reason}; `
        : '')
    const readHint = storedHint(execution)
    const hint = reuse && suffix.includes(readHint) ? '' : `\n${note}${readHint}`
    const preview = storedPreview(
      body,
      execution,
      'first-page',
      this.#inlineBytes - Buffer.byteLength(suffix),
    )
    return {
      value: error
        ? { code: error.code, stored: !!execution.stored }
        : { stored: !!execution.stored },
      text: preview + hint + suffix,
      trustedSuffix: suffix,
      execution,
      ...(history === undefined ? {} : { history }),
      ...(error && { isError: true }),
    }
  }
}
