import { ProgramRunReceipts, ProgramSession, programValue } from 'arcanist'
import { describeError, MAX_PROGRAM_BYTES } from 'sigil'

import { dispatchEvent } from '#dsh-grimoire/host/dispatch-events'
import { programBudget } from '#dsh-grimoire/kernel/budget'
import { DEFAULT_KERNEL_SETTINGS } from '#dsh-grimoire/kernel/config'
import {
  createInstanceLease,
  createKernelIdentity,
  schedulingScope,
  supportsKernelInstanceLeases,
  takeKernelLoss,
} from '#dsh-grimoire/kernel/instance'
import { RunOutput } from '#dsh-grimoire/kernel/receipts'
import { KernelWorker } from '#dsh-grimoire/kernel/worker'
import { renderSchema } from '#dsh-grimoire/mcp/schema'
import { PROGRAM_INLINE_BYTES } from '#dsh-grimoire/result/index'

import type { Arcanist, CallContext, CodeModeInput, Produced } from 'arcanist'

import type { KernelSettings } from '#dsh-grimoire/kernel/config'
import type { KernelInstanceLease } from '#dsh-grimoire/kernel/instance'
import type { KernelReply } from '#dsh-grimoire/kernel/worker'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

export const DEFAULT_KERNEL_LIMITS = {
  memoryMiB: 256,
  totalMiB: 2048,
  timeoutMs: 120_000,
  concurrency: 16,
}
export type KernelLimits = typeof DEFAULT_KERNEL_LIMITS

interface Submission {
  readonly call: CallContext
  readonly input: CodeModeInput
  readonly deadline: number
  readonly cancel: AbortController
  readonly grant?: () => void
  readonly complete: (output: Produced) => void
}

interface Retirement {
  readonly worker: KernelWorker
  pending?: Promise<boolean>
}

async function waitForRetirement(work: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  const stopped = Promise.withResolvers<boolean>()
  const stop = () => stopped.resolve(false)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([work, stopped.promise])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

interface Kernel {
  readonly owner: string
  readonly isolated: boolean
  readonly queue: Set<Submission>
  worker?: KernelWorker
  sdk?: ProgramSession
  active?: Submission
  lastUsed: number
}

function refused(code: string, message: string): Produced {
  return {
    value: { code, message, dispatched: false },
    isError: true,
    text: `${code}: ${message} Code not executed.`,
  }
}

const stateLost = (why: string) => refused('code_mode_state_lost', why)

/** Reserve the worker's full limit until exit. Never evict active or queued work. */
export class KernelPool {
  readonly #sessions = new Map<string, Kernel>()
  readonly #retiring = new Map<string, Retirement>()
  readonly #loss = new Map<string, string>()
  readonly #limits: KernelLimits
  readonly #core: Arcanist
  readonly #provider?: HostResultProvider
  readonly #settings: KernelSettings
  #lease?: KernelInstanceLease
  #instanceId = 'local'
  #generation = 0
  #clock = 0
  #disposed = false
  #disposal?: Promise<void>

  constructor(
    core: Arcanist,
    limits: KernelLimits = DEFAULT_KERNEL_LIMITS,
    provider?: HostResultProvider,
    settings: KernelSettings = DEFAULT_KERNEL_SETTINGS,
  ) {
    this.#core = core
    this.#limits = limits
    this.#provider = provider
    this.#settings = settings
    const { stateDir, backend } = settings
    if (stateDir && (supportsKernelInstanceLeases() || backend.kind !== 'local')) {
      this.#lease = createInstanceLease(
        backend.kind === 'local' ? 'local' : backend.deployment,
        stateDir,
        schedulingScope(backend),
      )
      this.#instanceId = this.#lease.instanceId
    }
  }

  /** Claimed only by the owner's next accepted pre-step, never by a tool call. */
  takeNotice(owner: string): string | undefined {
    const restored = this.#settings.stateDir && takeKernelLoss(this.#settings.stateDir, owner)
    const reason = this.#loss.get(owner) ?? (restored ? 'controller restarted' : undefined)
    if (!reason) return undefined
    this.#loss.delete(owner)
    return `Code Mode kernel lost (${reason}). Its variables, functions and file observations are gone. Registered jobs and stored results remain available. Inspect them before continuing; do not replay side effects.`
  }

  run(call: CallContext, input: CodeModeInput): Promise<Produced> {
    const isolated = input.run_in_background === true
    const owner = isolated ? call.execution!.id! : call.agentId
    if (this.#disposed || call.signal.aborted)
      return Promise.resolve(refused('cancelled', 'Request cancelled.'))
    const reason = this.#loss.get(owner)
    if (reason && !input.reset && !this.#sessions.has(owner))
      return Promise.resolve(stateLost(reason))
    const timeout = Math.min(
      input.timeout_ms ?? this.#limits.timeoutMs,
      this.#limits.timeoutMs,
      Math.ceil(call.execution?.remainingMs ?? Infinity),
    )
    if (timeout <= 0) return Promise.resolve(refused('timeout', 'Expired before admission.'))
    let kernel = this.#sessions.get(owner)
    if (!kernel) {
      kernel = { owner, isolated, queue: new Set(), lastUsed: 0 }
      this.#sessions.set(owner, kernel)
    }
    const slot = kernel
    const result = Promise.withResolvers<Produced>()
    const cancel = new AbortController()
    const deadline = performance.now() + timeout
    let grant: (() => void) | undefined
    try {
      grant = this.#core.contextFor(call).memory?.capture?.(call.agentId)
    } catch (error) {
      grant = () => {
        throw error
      }
    }
    const stop = (expired: boolean): void => {
      if (slot.queue.delete(item)) {
        item.complete(
          expired
            ? refused('timeout', 'Expired in queue.')
            : refused('cancelled', 'Withdrawn from queue.'),
        )
      } else cancel.abort(expired ? 'timeout' : 'cancelled')
    }
    const abort = () => stop(false)
    const timer = setTimeout(() => stop(true), timeout)
    const item: Submission = {
      call,
      input,
      deadline,
      cancel,
      ...(grant === undefined ? {} : { grant }),
      complete(output) {
        clearTimeout(timer)
        call.signal.removeEventListener('abort', abort)
        result.resolve(output)
      },
    }
    call.signal.addEventListener('abort', abort, { once: true })
    slot.queue.add(item)
    if (!slot.active) void this.#drain(slot)
    return result.promise
  }

  async #drain(slot: Kernel): Promise<void> {
    for (const item of slot.queue) {
      slot.queue.delete(item)
      slot.active = item
      try {
        // oxlint-disable-next-line no-await-in-loop -- Cells finish in queue order before the worker can be reused.
        item.complete(await this.#execute(slot, item))
      } catch (error) {
        this.#lose(slot, 'kernel failure')
        item.complete({
          value: { code: 'code_mode_crash' },
          isError: true,
          text: `code_mode_crash: ${describeError(error)}. State lost; inspect effects before retrying.`,
        })
      } finally {
        slot.active = undefined
        if (slot.isolated) this.#stop(slot)
        slot.lastUsed = ++this.#clock
      }
    }
    if (!slot.worker && this.#sessions.get(slot.owner) === slot) this.#sessions.delete(slot.owner)
  }

  async #admit(slot: Kernel, item: Submission): Promise<Produced | undefined> {
    const { memoryMiB, totalMiB, concurrency } = this.#limits
    const { signal } = item.cancel
    if (this.#disposed || signal.aborted || this.#sessions.get(slot.owner) !== slot)
      return refused(
        signal.reason === 'timeout' ? 'timeout' : 'cancelled',
        'Stopped before startup.',
      )
    if (performance.now() >= item.deadline) return refused('timeout', 'Expired before startup.')
    const retiring = this.#retiring.get(slot.owner)
    if (retiring) {
      const released = await waitForRetirement(this.#retire(slot.owner, retiring), signal)
      if (!released && !signal.aborted)
        return refused('overloaded', 'Previous executor removal is not confirmed.')
      // Another owner can take a released slot before this continuation runs.
      return this.#admit(slot, item)
    }
    let count = this.#retiring.size
    let oldest: Kernel | undefined
    for (const other of this.#sessions.values()) {
      if (!other.worker) continue
      count++
      if (!other.active && !other.queue.size && (!oldest || other.lastUsed < oldest.lastUsed))
        oldest = other
    }
    if ((count + 1) * memoryMiB > totalMiB) {
      if (!this.#retiring.size) {
        if (!oldest || memoryMiB > totalMiB)
          return refused('overloaded', 'All available kernel memory is busy.')
        this.#lose(oldest, 'memory pressure')
      }
      // Killing is asynchronous. Charge the reservation until the process has exited.
      const retirements = Array.from(this.#retiring, ([id, entry]) => this.#retire(id, entry))
      const available = await waitForRetirement(Promise.race(retirements), signal)
      if (!available && !signal.aborted)
        return refused('overloaded', 'Executor retirement is not confirmed.')
      return this.#admit(slot, item)
    }
    const sdk = new ProgramSession(this.#core, {
      renderMcpSdk: (server, tool) => renderSchema(server, tool, 'member'),
    })
    const backend = this.#settings.backend
    const identity = createKernelIdentity({
      owner: slot.owner,
      generation: ++this.#generation,
      deployment: backend.kind === 'local' ? 'local' : backend.deployment,
      instanceId: this.#instanceId,
    })
    if (!slot.isolated) this.#lease?.track(slot.owner)
    const worker = new KernelWorker(
      memoryMiB * 1024 ** 2,
      concurrency,
      (why) => {
        if (slot.worker === worker && !slot.active) this.#lose(slot, why)
      },
      (handles) => sdk.release(handles),
      undefined,
      { settings: this.#settings, identity },
    )
    slot.worker = worker
    slot.sdk = sdk
    return undefined
  }

  async #execute(slot: Kernel, item: Submission): Promise<Produced> {
    const { input, deadline, call } = item
    if (deadline <= performance.now()) return refused('timeout', 'Expired in queue.')
    if (input.reset) this.#stop(slot)
    if (!slot.worker) {
      const denied = await this.#admit(slot, item)
      if (denied) return denied
      if (!slot.worker) return refused('cancelled', 'Kernel disposed before execution.')
    }
    const worker = slot.worker
    const sdk = slot.sdk!
    const receipts = new ProgramRunReceipts(PROGRAM_INLINE_BYTES, (path) =>
      this.#core.canReuseProgramResult(call.agentId, path),
    )
    const outputBody = new RunOutput(this.#core, call, this.#provider)
    const { signal } = item.cancel
    const budget = programBudget(signal, this.#limits.concurrency)
    const inner = { ...call, signal, program: { budget, maxBytes: MAX_PROGRAM_BYTES } }
    let result: KernelReply
    try {
      const methods = await sdk.methodTable(inner, item.grant)
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining < 1) return refused('timeout', 'Expired during startup.')
      result = await worker.run(
        input.code,
        remaining,
        signal,
        async (req) => {
          let output: Produced
          try {
            output = await sdk.invoke(inner, req)
          } catch (error) {
            receipts.rejected()
            throw error
          }
          dispatchEvent('code-mode', req.method, req.target, req.args, output)
          receipts.observe(req.method, output)
          return programValue(output)
        },
        () => budget.sealAdmission(),
        (chunk) => outputBody.append(chunk),
        methods,
        () => call.execution?.start(),
      )
    } catch (error) {
      result = { fatal: true, error: { code: 'code_mode_crash', message: describeError(error) } }
    } finally {
      budget.close()
    }
    if (signal.aborted) {
      const timeout = signal.reason === 'timeout'
      result = {
        ...result,
        fatal: true,
        error: {
          code: timeout ? 'code_mode_timeout' : 'cancelled',
          message: timeout ? 'Script deadline exceeded' : 'Script cancelled',
        },
      }
    }
    if (result.fatal) {
      // A worker that died before the deadline cannot drain its outstanding RPCs.
      item.cancel.abort('worker exited')
      const error = result.error ?? { code: 'code_mode_crash', message: 'Worker exited' }
      if (error.code === 'code_mode_unavailable') this.#stop(slot)
      else {
        this.#lose(slot, error.code)
        result = {
          ...result,
          error: {
            ...error,
            message: `${error.message}. State lost; pending effects may have run.`,
          },
        }
      }
    }
    return receipts.finish(result, outputBody.received, (text, complete) =>
      outputBody.publish(text, complete),
    )
  }

  #stop(slot: Kernel): void {
    const worker = slot.worker
    slot.worker = undefined
    slot.sdk = undefined
    if (!worker) return
    const retirement: Retirement = { worker }
    this.#retiring.set(slot.owner, retirement)
    void this.#retire(slot.owner, retirement, worker.terminated)
    worker.close()
    if (!slot.isolated) this.#lease?.forget(slot.owner)
  }

  /** An uncertain removal keeps its reservation. A later admission can reconcile
   * that same immutable resource; concurrent waiters share a single check. */
  #retire(owner: string, entry: Retirement, first?: Promise<boolean>): Promise<boolean> {
    entry.pending ??= (first ?? entry.worker.reconcile()).then((released) => {
      if (released) this.#retiring.delete(owner)
      else entry.pending = undefined
      return released
    })
    return entry.pending
  }

  #lose(slot: Kernel, reason: string): void {
    if (this.#sessions.get(slot.owner) !== slot) return
    this.#sessions.delete(slot.owner)
    this.#stop(slot)
    if (!slot.isolated) this.#loss.set(slot.owner, reason)
    for (const item of slot.queue) item.complete(stateLost(reason))
    slot.queue.clear()
  }

  remove(owner: string): void {
    const slot = this.#sessions.get(owner)
    if (slot) {
      this.#lose(slot, 'agent disposed')
      slot.active?.cancel.abort('disposed')
    }
    this.#loss.delete(owner)
  }

  dispose(): Promise<void> {
    this.#disposal ??= this.#shutdown()
    return this.#disposal
  }

  async #shutdown(): Promise<void> {
    this.#disposed = true
    for (const owner of this.#sessions.keys()) this.remove(owner)
    this.#loss.clear()
    const lease = this.#lease
    this.#lease = undefined
    if (this.#retiring.size > 0) {
      const released = await Promise.all(
        Array.from(this.#retiring, ([owner, entry]) => this.#retire(owner, entry)),
      )
      if (!released.every(Boolean)) {
        lease?.abandon()
        return
      }
    }
    lease?.release()
  }
}
