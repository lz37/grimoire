import { CoreError } from 'arcanist'
import { METHOD_JOB_WAIT } from 'sigil'

/**
 * The host adapter behind the `wait` tool.
 *
 * The core resolved and authorized every reference before this port sees it.
 * This layer only decides *how* to wait: one `job.wait` per node, merged with the
 * subagent ledger, bounded by the caller's own budget, and interrupted by any
 * message this host delivers.
 *
 * Nothing here cancels work. A timeout, a cancellation, or an incoming message
 * stops watching; the jobs and children keep running, and the answer names what
 * was pending at that moment.
 */
import type { WaitInput, WaitResult, WaitSource } from 'arcanist'
import type { JobInfo, JobWaitResult, SigilHub } from 'sigil'

import type { ActivationLedgerView } from '#dsh-grimoire/host/activation'

/** Extra transport headroom over the caller budget, so the node's own wait ends first. */
const TRANSPORT_SLACK_MS = 5_000

/** How long one stopped wait may take to answer with current snapshots. */
const STOP_GRACE_MS = 1_000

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
  /** True once this port aborted the call itself; its rejection is not a failure. */
  stopped: boolean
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

/**
 * Stop watching every call still in flight.
 *
 * Aborting the request stops the node's own wait loop; it never stops the job.
 * The answer already on the wire is still useful, so this waits a short, bounded
 * moment for it and then leaves the request to settle on its own.
 */
async function stopCalls(calls: ReadonlyMap<string, NodeWait>): Promise<void> {
  const inflight: Array<Promise<void>> = []
  for (const call of calls.values()) {
    if (call.done) continue
    call.stopped = true
    call.controller.abort()
    inflight.push(call.settled)
  }
  if (inflight.length === 0) return
  const { promise: grace, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, STOP_GRACE_MS)
  timer.unref?.()
  try {
    await Promise.race([Promise.all(inflight), grace])
  } finally {
    clearTimeout(timer)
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
  const deadline = Date.now() + input.timeoutMs
  const calls = new Map<string, NodeWait>()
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

  try {
    if (!input.signal.aborted && byNode.size > 0) {
      for (const [node, ids] of byNode) {
        const controller = new AbortController()
        const { promise: settled, resolve: markSettled } = Promise.withResolvers<void>()
        const call: NodeWait = {
          controller,
          settled,
          markSettled,
          done: false,
          stopped: false,
        }
        calls.set(node, call)
        const remaining = Math.max(1, deadline - Date.now())
        options.hub
          .request<JobWaitResult>(
            node,
            METHOD_JOB_WAIT,
            { ids, mode: input.mode, timeout_ms: remaining },
            {
              deadlineMs: remaining + TRANSPORT_SLACK_MS,
              signal: controller.signal,
            },
          )
          .then(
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
    }

    // The budget is one absolute deadline for the whole call, not one per node.
    timer = setTimeout(() => waiter.push('timer'), Math.max(0, deadline - Date.now()))
    timer.unref?.()

    let outcome: WaitResult['outcome']
    for (;;) {
      if (input.signal.aborted) {
        outcome = 'cancelled'
        break
      }
      const failure = [...calls.values()].find(
        (call) => call.done && call.error !== undefined && !call.stopped,
      )
      if (failure !== undefined) {
        await stopCalls(calls)
        throw failure.error
      }
      if (satisfied(input.mode, jobs, subagents, calls, options.ledger)) {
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
      await stopCalls(calls)
      const failed = [...calls.values()].find(
        (call) => call.done && call.error !== undefined && !call.stopped,
      )
      if (failed !== undefined) throw failed.error
      outcome = satisfied(input.mode, jobs, subagents, calls, options.ledger) ? 'ready' : 'message'
      break
    }

    // Every non-ready outcome stops watching; `ready` already observed enough.
    await stopCalls(calls)
    return answer(outcome)
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
    offLedger()
    offBroker()
  }
}
