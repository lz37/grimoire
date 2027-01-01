import { randomUUID } from 'node:crypto'

import { describeError } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'
import { Foreground } from '#arcanist/runtime/foreground'
import { programOutputReceipt, storedHint } from '#arcanist/sources/result'

import type { JobStatus } from 'sigil'

import type { Origin } from '#arcanist/runtime/result-index'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

const PREFIX = 'ctl:'
const HISTORY = 256
const INLINE_JOB_BYTES = 2048
const MAX_TRANSFERS = 16

export function controlId(id: string): boolean {
  return id.startsWith(PREFIX)
}

export interface ExecutionOptions {
  readonly description?: string
  readonly timeout_ms?: number
  readonly wait_ms?: number
  readonly run_in_background?: boolean
}

export type ControllerKind = 'code_mode' | 'transfer'

export type ControllerJob = {
  readonly id: string
  readonly kind: ControllerKind
  readonly label: string
  readonly description?: string
  readonly started_at: number
  status: JobStatus
  finished_at?: number
  detail?: string
  bytes: number
  lines: number
}

interface Entry {
  readonly job: ControllerJob
  readonly origins: readonly Origin[]
  readonly cancel: AbortController
}

export interface JobOwner {
  readonly instance?: object
  readonly visible: Map<string, Entry>
  readonly active: Set<AbortController>
  readonly listeners: Set<() => void>
}

export type JobNotification = (owner: string, instance: object | undefined, text: string) => void

export function controlJob(owner: JobOwner | undefined, id: string, target?: string): Entry {
  if (target !== undefined)
    throw new CoreError('bad_frame', 'A controller job takes only {id}; omit target')
  const entry = owner?.visible.get(id)
  if (!entry) throw new CoreError('gone', `Unknown or expired job ${id}`, { reason: 'job_unknown' })
  return entry
}

export function stopJob(owner: JobOwner | undefined, id: string, reason?: string): Produced {
  const { job, cancel } = controlJob(owner, id)
  const done = job.finished_at !== undefined
  if (!done && !cancel.signal.aborted) {
    job.status = 'stopping'
    job.detail = reason ?? 'cancellation requested'
    cancel.abort(job.detail)
  }
  const outcome = done ? 'already-finished' : 'cancellation-requested'
  return textProduced(
    { outcome, job: { ...job } },
    `${id}: ${outcome} (${job.status})${job.detail ? `: ${job.detail}` : ''}`,
  )
}

function finish(
  job: ControllerJob,
  output: Produced,
  call: CallContext,
  publish: RuntimePorts['publishOutput'],
): string {
  const cancelled =
    job.status === 'stopping' && output.isError && (job.kind !== 'transfer' || output.cancelled)
  job.status = cancelled ? 'killed' : output.isError ? 'failed' : 'completed'
  job.finished_at = Date.now()
  const body = output.text ?? JSON.stringify(output.value)
  const bytes = Buffer.byteLength(body)
  const execution =
    output.execution ??
    (bytes > INLINE_JOB_BYTES
      ? programOutputReceipt(bytes, publish?.(call, body, INLINE_JOB_BYTES))
      : undefined)
  job.bytes = execution?.facts?.bytes_kept ?? bytes
  job.lines = execution?.facts?.total_lines ?? (body ? body.split('\n').length : 0)
  let note = body
  if (execution?.stored || execution?.storageError) {
    // Notices are injected user messages without `meta.history`; preserve the
    // trusted stored result receipt in their text, or say registration failed.
    const summary = job.kind === 'transfer' ? JSON.stringify(output.value) + '\n' : ''
    note = summary + storedHint(execution) + (output.trustedSuffix ?? '')
  }
  job.detail = [job.detail, note].filter(Boolean).join('; ')
  return `[job_finished] ${job.kind} ${JSON.stringify({ id: job.id })} ${job.status}\n${job.detail}`
}

/** Admission and ownership are common. Only the executor can say it has actually started. */
export class UnseenServant {
  readonly #owners = new Map<string, JobOwner>()
  readonly #notify?: JobNotification
  #transfers = 0

  readonly #publish?: RuntimePorts['publishOutput']

  constructor(notify?: JobNotification, publish?: RuntimePorts['publishOutput']) {
    this.#publish = publish
    this.#notify = notify
  }

  claim(id: string, instance?: object): JobOwner {
    const previous = this.#owners.get(id)
    if (previous?.instance === instance && previous) return previous
    this.release(id)
    const owner: JobOwner = {
      instance,
      visible: new Map(),
      active: new Set(),
      listeners: new Set(),
    }
    this.#owners.set(id, owner)
    return owner
  }

  instance(id: string) {
    return this.#owners.get(id)?.instance
  }

  owner(call: CallContext): JobOwner | undefined {
    const owner = this.#owners.get(call.agentId)
    return owner?.instance === call.agentInstance ? owner : undefined
  }

  release(id: string, instance?: object): void {
    const owner = this.#owners.get(id)
    if (!owner || (instance !== undefined && owner.instance !== instance)) return
    this.#owners.delete(id)
    for (const run of owner.active) run.abort('Agent released')
    for (const wake of owner.listeners) wake()
    owner.visible.clear()
  }

  dispose(): void {
    for (const id of this.#owners.keys()) this.release(id)
  }

  run(
    call: CallContext,
    kind: ControllerKind,
    options: ExecutionOptions,
    timeoutMs: number,
    execute: (call: CallContext) => Promise<Produced>,
    origins: readonly Origin[] = [],
  ): Promise<Produced> {
    const { agentId, signal, agentInstance } = call
    const owner =
      this.owner(call) ??
      (agentInstance === undefined && !this.#owners.has(agentId) ? this.claim(agentId) : undefined)
    if (!owner) throw new CoreError('target_denied', 'Agent is no longer active')
    if (signal.aborted) throw new CoreError('cancelled', 'Cancelled before admission')
    if (kind === 'transfer' && this.#transfers >= MAX_TRANSFERS)
      throw new CoreError('overloaded', 'Transfer capacity is busy')
    const id = PREFIX + randomUUID()
    const cancel = new AbortController()
    const withdraw = () => cancel.abort(signal.reason)
    const pending = Promise.withResolvers<Produced>()
    let job: ControllerJob | undefined
    const execution = new Foreground({
      id,
      timeoutMs,
      parent: options.run_in_background ? undefined : call.execution,
      waitMs: options.run_in_background ? 0 : call.program ? Infinity : (options.wait_ms ?? 30_000),
      handoff: () => {
        if (cancel.signal.aborted) return
        signal.removeEventListener('abort', withdraw)
        job = {
          id,
          kind,
          label: kind,
          status: 'running',
          started_at: Date.now(),
          bytes: 0,
          lines: 0,
          ...(options.description === undefined ? {} : { description: options.description }),
        }
        owner.visible.set(id, { job, origins, cancel })
        pending.resolve({
          ...textProduced(
            { id },
            `${kind} running: ${JSON.stringify({ id })}. Use wait or job_kill with this reference.`,
          ),
          programReceipt: { job: id },
        })
      },
    })
    if (kind === 'transfer') this.#transfers++
    owner.active.add(cancel)
    signal.addEventListener('abort', withdraw, { once: true })
    const run = async () => {
      let output: Produced
      try {
        output = await execute({ ...call, signal: cancel.signal, execution })
      } catch (error) {
        if (!job) {
          pending.reject(error)
          return
        }
        output = { isError: true, value: null, text: describeError(error) }
      } finally {
        execution.close()
        signal.removeEventListener('abort', withdraw)
        owner.active.delete(cancel)
        if (kind === 'transfer') this.#transfers--
      }
      if (!job) {
        pending.resolve(output)
        return
      }
      if (this.#owners.get(agentId) !== owner) return
      const message = finish(job, output, call, this.#publish)
      for (const wake of owner.listeners) wake()
      if (owner.visible.size > HISTORY) {
        for (const [key, entry] of owner.visible) {
          if (entry.job.finished_at !== undefined && entry.job !== job) owner.visible.delete(key)
          if (owner.visible.size <= HISTORY) break
        }
      }
      this.#notify?.(agentId, agentInstance, message)
    }
    void run().catch((error: unknown) => call.log(`job ${id}: ${describeError(error)}`))
    return pending.promise
  }
}
