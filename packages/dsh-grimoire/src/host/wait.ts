import { ANONYMOUS_AGENT_ID, CoreError } from 'arcanist'
import { METHOD_JOB_WAIT } from 'sigil'

/**
 * The host adapter behind the `wait` tool.
 *
 * The core resolved and authorized every reference before this port sees it,
 * and supplies a per-destination slot for each actual node send. This layer
 * decides *how* to wait: one `job.wait` per node, merged with the subagent
 * ledger, bounded by the caller's own budget, and interrupted by any message
 * this host delivers.
 *
 * Nothing here cancels work. A timeout, a cancellation, or an incoming message
 * stops watching; the jobs and children keep running, and the answer names what
 * was pending at that moment.
 */
import type { WaitInput, WaitResult, WaitSource } from 'arcanist'
import type { JobInfo, JobWaitResult, RequestBinding, SigilHub } from 'sigil'

import type { ActivationLedgerView } from '#dsh-grimoire/host/activation'

/** Extra transport headroom over the caller budget, so the node's own wait ends first. */
const TRANSPORT_SLACK_MS = 5_000

/** How long an already-sent wait may take to answer with its timeout or stop snapshot. */
const DELIVERY_GRACE_MS = 1_000

/** The statuses a closed job reports; anything else is still running. */
const TERMINAL_JOB = new Set(['completed', 'killed', 'failed'])

/** What one node's wait is doing right now. */
interface NodeWait {
  readonly controller: AbortController
  readonly settled: Promise<void>
  readonly markSettled: () => void
  answer?: JobWaitResult
  error?: unknown
  done: boolean
  /** True once the request actually reached the hub, after any slot wait. */
  sent: boolean
  /** True once this port stopped watching the call itself; its rejection is not a failure. */
  stopped: boolean
  /** Release a local wait's held slot normally, without cancelling the call. */
  release?: () => void
}

/** Why the wait loop woke up. */
type Wake = 'node' | 'ledger' | 'broker' | 'abort' | 'timer'

/**
 * The process-wide message door that interrupts a wait.
 *
 * Any message this host injects — a finished job, a settled subagent, a node
 * replacement — is announced here before the next step. A wait that is parked
 * answers with `message` instead of blocking until its budget expires, exactly
 * as if the message had reached the Agent.
 */
export class HostBroker {
  readonly #listeners = new Map<string, Set<() => void>>()

  /** Announce one delivered (or about to be delivered) message to one Agent. */
  announce(agentId: string): void {
    const listeners = this.#listeners.get(agentId)
    if (listeners === undefined) return
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // A wake-up is not a decision; one failing listener must not starve the rest.
      }
    }
  }

  onAnnounce(agentId: string, listener: () => void): () => void {
    const listeners = this.#listeners.get(agentId) ?? new Set<() => void>()
    listeners.add(listener)
    this.#listeners.set(agentId, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.#listeners.delete(agentId)
    }
  }
}

/** Everything the wait port reads. */
export interface WaitPortOptions {
  readonly hub: Pick<SigilHub, 'request'>
  readonly ledger: ActivationLedgerView
  readonly broker: Pick<HostBroker, 'onAnnounce'>
}

/**
 * Build the host's `WaitSource`.
 *
 * The returned object is stateless between calls: each settle owns its timers,
 * listeners, and per-node cancellations, and releases all of them before it
 * answers.
 */
export function createWaitPort(options: WaitPortOptions): WaitSource {
  return {
    settle(input) {
      return settleWait(options, input)
    },
  }
}

/** Drop duplicate `(node, id)` references, keeping the first target spelling and order. */
function uniqueJobs(input: WaitInput): WaitInput['jobs'] {
  const seen = new Set<string>()
  const jobs: Array<WaitInput['jobs'][number]> = []
  for (const job of input.jobs) {
    const key = `${job.node}\u0000${job.id}`
    if (seen.has(key)) continue
    seen.add(key)
    jobs.push(job)
  }
  return jobs
}

/** One ordered wake queue with at most one parked waiter. */
class Waiter {
  readonly #queue: Wake[] = []
  #park: { readonly promise: Promise<Wake>; readonly resolve: (wake: Wake) => void } | undefined

  push(wake: Wake): void {
    const parked = this.#park
    if (parked === undefined) {
      this.#queue.push(wake)
      return
    }
    this.#park = undefined
    parked.resolve(wake)
  }

  next(): Promise<Wake> {
    const queued = this.#queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    const { promise, resolve } = Promise.withResolvers<Wake>()
    this.#park = { promise, resolve }
    return promise
  }
}

/** The state one settle accumulated from every node answer. */
class Observations {
  readonly #calls: ReadonlyMap<string, NodeWait>

  constructor(calls: ReadonlyMap<string, NodeWait>) {
    this.#calls = calls
  }

  job(node: string, id: string): JobInfo | undefined {
    return this.#calls.get(node)?.answer?.jobs?.find((job) => job.id === id)
  }

  jobTerminal(node: string, id: string): boolean {
    const status = this.job(node, id)?.status
    return status !== undefined && TERMINAL_JOB.has(status)
  }
}

/** The observations one answer carries, before its interruption reason. */
type WaitRows = Omit<WaitResult, 'outcome'>

/** Build the answer rows from the last snapshots every node returned. */
function rows(
  options: WaitPortOptions,
  jobs: WaitInput['jobs'],
  subagents: readonly string[],
  calls: ReadonlyMap<string, NodeWait>,
): WaitRows {
  const seen = new Observations(calls)
  const jobRows = jobs.map((job) => ({
    target: job.target,
    node: job.node,
    id: job.id,
    status: seen.job(job.node, job.id)?.status ?? 'unknown',
  }))
  const pendingJobs = jobs.filter((job) => !seen.jobTerminal(job.node, job.id))
  const subagentRows = subagents.map((id) => {
    const entry = options.ledger.get(id)
    if (entry === undefined) return { id, status: 'running' }
    return {
      id,
      status: entry.status,
      ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
    }
  })
  const pendingSubagents = subagents.filter((id) => {
    const entry = options.ledger.get(id)
    return entry === undefined || entry.status === 'running'
  })
  return { jobs: jobRows, subagents: subagentRows, pendingJobs, pendingSubagents }
}

/** Whether the requested mode is satisfied by the state observed so far. */
function satisfied(
  mode: WaitInput['mode'],
  jobs: WaitInput['jobs'],
  subagents: readonly string[],
  calls: ReadonlyMap<string, NodeWait>,
  ledger: ActivationLedgerView,
): boolean {
  const seen = new Observations(calls)
  const jobTerminal = jobs.map((job) => seen.jobTerminal(job.node, job.id))
  const subagentTerminal = subagents.map((id) => {
    const entry = ledger.get(id)
    return entry !== undefined && entry.status !== 'running'
  })
  if (mode === 'any') return jobTerminal.some(Boolean) || subagentTerminal.some(Boolean)
  return jobTerminal.every(Boolean) && subagentTerminal.every(Boolean)
}

/** Await a held local slot until it is released or the wait is stopped. */
function heldLocal(signal: AbortSignal, released: Promise<void>): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  if (signal.aborted) {
    reject(
      new CoreError('cancelled', 'local wait was stopped before dispatch', {
        reason: 'cancelled',
        dispatched: false,
      }),
    )
    return promise
  }
  const onAbort = (): void => {
    signal.removeEventListener('abort', onAbort)
    reject(
      new CoreError('cancelled', 'local wait was cancelled', {
        reason: 'cancelled',
        dispatched: false,
      }),
    )
  }
  signal.addEventListener('abort', onAbort, { once: true })
  released.then(
    () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    },
    (error: unknown) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    },
  )
  return promise
}

/** Stop one local budget-held wait: abort queued or cancelled, release completed. */
async function stopLocal(
  call: NodeWait | undefined,
  disposition: 'release' | 'abort',
): Promise<void> {
  if (call === undefined || call.done) return
  if (!call.sent) {
    // Never dispatched: cancel its slot wait immediately, never grant grace.
    call.stopped = true
    call.controller.abort()
    return
  }
  call.stopped = true
  if (disposition === 'abort') call.controller.abort()
  else if (call.release !== undefined) call.release()
  else call.controller.abort()
  const { promise: grace, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, DELIVERY_GRACE_MS)
  timer.unref?.()
  try {
    await Promise.race([call.settled, grace])
  } finally {
    clearTimeout(timer)
  }
  if (!call.done) call.controller.abort()
}

/**
 * Stop watching every call still in flight.
 *
 * Queued calls never reached the hub, so aborting them is immediate and gets
 * no delivery grace. Already-sent calls are the only ones that can still answer
 * with a snapshot: `abort` requests that on the wire and waits a bounded moment
 * for the answer, while `drain` lets the node's own budget expiry answer first
 * and only aborts whatever remains after the bounded delivery grace.
 */
async function stopCalls(
  calls: ReadonlyMap<string, NodeWait>,
  mode: 'abort' | 'drain',
): Promise<void> {
  const sent: NodeWait[] = []
  for (const call of calls.values()) {
    if (call.done) continue
    if (!call.sent) {
      call.stopped = true
      call.controller.abort()
      continue
    }
    if (mode === 'abort') {
      call.stopped = true
      call.controller.abort()
    }
    sent.push(call)
  }
  if (sent.length === 0) return
  const { promise: grace, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, DELIVERY_GRACE_MS)
  timer.unref?.()
  try {
    await Promise.race([Promise.all(sent.map((call) => call.settled)), grace])
  } finally {
    clearTimeout(timer)
  }
  if (mode === 'drain') {
    for (const call of sent) {
      if (call.done) continue
      call.stopped = true
      call.controller.abort()
    }
  }
}

/** One settle: start the node waits, then park until a decision is possible. */
async function settleWait(options: WaitPortOptions, input: WaitInput): Promise<WaitResult> {
  const jobs = uniqueJobs(input)
  const subagents = [...new Set(input.subagents)]
  for (const id of subagents) {
    if (options.ledger.get(id) !== undefined) continue
    // A wait is not a discovery call: an id this process never started (or a
    // resumed id from before a host restart) cannot become ready by waiting.
    throw new CoreError('target_invalid', `no subagent ${id} is known to this host`, {
      reason: 'subagent_unknown',
      id,
    })
  }
  const agent = input.agentId === ANONYMOUS_AGENT_ID ? undefined : input.agentId
  const deadline = Date.now() + input.timeoutMs
  const calls = new Map<string, NodeWait>()
  let local: NodeWait | undefined
  const waiter = new Waiter()
  const offLedger = options.ledger.onChange(() => waiter.push('ledger'))
  const offBroker = options.broker.onAnnounce(input.agentId, () => waiter.push('broker'))
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = (): void => waiter.push('abort')
  input.signal.addEventListener('abort', onAbort, { once: true })

  const byNode = new Map<string, string[]>()
  for (const job of jobs) {
    const ids = byNode.get(job.node)
    if (ids === undefined) byNode.set(job.node, [job.id])
    else ids.push(job.id)
  }

  const answer = (outcome: WaitResult['outcome']): WaitResult => ({
    ...rows(options, jobs, subagents, calls),
    outcome,
  })

  const failedCall = (): NodeWait | undefined => {
    for (const call of calls.values()) {
      if (call.done && call.error !== undefined && !call.stopped) return call
    }
    if (local !== undefined && local.done && local.error !== undefined && !local.stopped) {
      return local
    }
    return undefined
  }

  try {
    // The budget is one absolute deadline for the whole call, covering any
    // per-node or local slot queueing as well as the waits themselves.
    timer = setTimeout(() => waiter.push('timer'), Math.max(0, deadline - Date.now()))
    timer.unref?.()

    if (!input.signal.aborted && byNode.size > 0) {
      for (const [node, ids] of byNode) {
        const controller = new AbortController()
        const { promise: settled, resolve: markSettled } = Promise.withResolvers<void>()
        const call: NodeWait = {
          controller,
          settled,
          markSettled,
          done: false,
          sent: false,
          stopped: false,
        }
        calls.set(node, call)
        let request: Promise<JobWaitResult> | undefined
        const send = (
          binding: RequestBinding | undefined,
          markDispatched?: () => void,
        ): Promise<JobWaitResult> => {
          // One node wait is one request: a repeated send reuses it and never
          // issues a second job.wait.
          if (request !== undefined) return request
          // Compute the remaining budget at the actual send, after any slot
          // wait, so queueing can never extend the wait's absolute deadline.
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            call.stopped = true
            controller.abort()
            request = Promise.reject(
              new CoreError('timeout', 'wait budget expired before dispatch', {
                reason: 'budget_expired',
              }),
            )
            return request
          }
          if (call.stopped || input.signal.aborted) {
            request = Promise.reject(
              new CoreError('cancelled', 'wait was stopped before dispatch', {
                reason: 'cancelled',
                dispatched: false,
              }),
            )
            return request
          }
          // The node's own wait gets the full remaining caller budget; a timeout
          // still has its pending snapshot delivered during the host's bounded
          // delivery grace, while a job finishing before the deadline is never
          // hidden behind an early node timeout.
          call.sent = true
          markDispatched?.()
          request = options.hub.request<JobWaitResult>(
            node,
            METHOD_JOB_WAIT,
            { ids, mode: input.mode, timeout_ms: remaining },
            {
              deadlineMs: remaining + TRANSPORT_SLACK_MS,
              signal: controller.signal,
              ...(agent === undefined ? {} : { agent }),
              ...(binding === undefined ? {} : { binding }),
            },
          )
          return request
        }
        const pending =
          input.run === undefined ? send(undefined) : input.run(node, controller.signal, send)
        pending.then(
          (result) => {
            call.answer = result
            call.done = true
            markSettled()
            waiter.push('node')
          },
          (error: unknown) => {
            call.error = error
            call.done = true
            markSettled()
            waiter.push('node')
          },
        )
      }
    } else if (!input.signal.aborted && input.runLocal !== undefined) {
      const runLocal = input.runLocal
      const controller = new AbortController()
      const slotSignal = AbortSignal.any([controller.signal, input.signal])
      const { promise: settled, resolve: markSettled } = Promise.withResolvers<void>()
      const hold = Promise.withResolvers<void>()
      const call: NodeWait = {
        controller,
        settled,
        markSettled,
        done: false,
        sent: false,
        stopped: false,
        release: () => hold.resolve(),
      }
      local = call
      let request: Promise<void>
      try {
        request = runLocal(slotSignal, async (markDispatched) => {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            call.stopped = true
            controller.abort()
            throw new CoreError('timeout', 'wait budget expired before local dispatch', {
              reason: 'budget_expired',
            })
          }
          if (call.stopped || input.signal.aborted || slotSignal.aborted) {
            throw new CoreError('cancelled', 'local wait was stopped before dispatch', {
              reason: 'cancelled',
              dispatched: false,
            })
          }
          call.sent = true
          markDispatched?.()
          waiter.push('node')
          await heldLocal(slotSignal, hold.promise)
        })
      } catch (error) {
        request = Promise.reject(error)
      }
      request.then(
        () => {
          call.done = true
          markSettled()
          waiter.push('node')
        },
        (error: unknown) => {
          call.error = error
          call.done = true
          markSettled()
          waiter.push('node')
        },
      )
    }

    let outcome: WaitResult['outcome']
    let alreadyStopped = false
    for (;;) {
      if (input.signal.aborted) {
        outcome = 'cancelled'
        break
      }
      const failure = failedCall()
      if (failure !== undefined) {
        await stopCalls(calls, 'abort')
        await stopLocal(local, 'abort')
        throw failure.error
      }
      if (
        satisfied(input.mode, jobs, subagents, calls, options.ledger) &&
        (local === undefined || local.sent)
      ) {
        outcome = 'ready'
        break
      }
      if (Date.now() >= deadline) {
        outcome = 'timeout'
        break
      }
      const wake = await waiter.next()
      if (wake !== 'broker') continue
      // A message is not a promise about the references: stop watching, take the
      // snapshots that are already on the wire, and answer with what is left.
      const failed = failedCall()
      if (failed !== undefined) {
        await stopCalls(calls, 'abort')
        await stopLocal(local, 'abort')
        throw failed.error
      }
      await stopCalls(calls, 'abort')
      await stopLocal(local, 'release')
      outcome = satisfied(input.mode, jobs, subagents, calls, options.ledger) ? 'ready' : 'message'
      alreadyStopped = true
      break
    }

    if (!alreadyStopped) {
      await stopCalls(calls, outcome === 'timeout' ? 'drain' : 'abort')
      await stopLocal(local, outcome === 'cancelled' ? 'abort' : 'release')
    }
    if (outcome === 'timeout') {
      if (input.signal.aborted) outcome = 'cancelled'
      else if (
        (local === undefined || local.sent) &&
        satisfied(input.mode, jobs, subagents, calls, options.ledger)
      ) {
        outcome = 'ready'
      }
    }
    return answer(outcome)
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
    offLedger()
    offBroker()
  }
}
