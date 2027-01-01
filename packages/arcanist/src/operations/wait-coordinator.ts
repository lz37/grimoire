import { CoreError } from '#arcanist/domain/errors'
import { destinationService, runInSlot } from '#arcanist/operations/job'
import { agentIdentity } from '#arcanist/tools/spec'

import type { JobStatus } from 'sigil'

import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { WaitJobRef, WaitMode, WaitResult, WaitSubagentRow } from '#arcanist/sources/types'
import type { ToolContext } from '#arcanist/tools/spec'

const LOCAL_WAIT_SERVICE = JSON.stringify([undefined, undefined, 'wait', undefined])
// Let the node's wait budget elapse before the transport deadline does.
const TRANSPORT_SLACK_MS = 5_000
const DELIVERY_GRACE_MS = 1_000
const TERMINAL_JOB: Partial<Record<JobStatus | 'unknown', true>> = {
  completed: true,
  killed: true,
  failed: true,
}

export interface PlannedWaitJob extends WaitJobRef {
  status: JobStatus | 'unknown'
}

export interface WaitDestination {
  readonly target: string
  readonly nodeId: string | undefined
  readonly routes: Dispatch[]
  readonly jobs: Map<string, PlannedWaitJob>
}

interface WaitPlan {
  readonly nodes: ReadonlyMap<string, WaitDestination>
  readonly jobs: readonly PlannedWaitJob[]
  readonly subagents: ReadonlySet<string>
  readonly mode: WaitMode
  readonly timeoutMs: number
}

type Outcome = WaitResult['outcome']
type Failure = { readonly error: unknown }

class WaitCall {
  readonly controller = new AbortController()
  readonly settled: Promise<void>
  sent = false
  accepting = true
  #finished: true | Failure | undefined

  constructor(send: (call: WaitCall) => Promise<void>, wake: () => void) {
    this.settled = send(this).then(
      () => {
        this.#finished = true
        wake()
      },
      (error: unknown) => {
        this.#finished = { error }
        wake()
      },
    )
  }

  get done(): boolean {
    return this.#finished !== undefined
  }

  get failure(): Failure | undefined {
    return this.#finished === true || this.controller.signal.aborted ? undefined : this.#finished
  }

  close(): void {
    this.accepting = false
    this.controller.abort()
  }
}

/** Queued calls stop immediately. Only sent requests get time to deliver a snapshot. */
async function stopNodes(calls: readonly WaitCall[], drain: boolean): Promise<void> {
  const inFlight: WaitCall[] = []
  for (const call of calls) {
    if (call.done) continue
    if (!call.sent) {
      call.close()
      continue
    }
    if (!drain) call.controller.abort()
    inFlight.push(call)
  }
  if (inFlight.length === 0) return

  const grace = Promise.withResolvers<void>()
  const timer = setTimeout(grace.resolve, DELIVERY_GRACE_MS)
  timer.unref?.()
  try {
    await Promise.race([Promise.all(inFlight.map((call) => call.settled)), grace.promise])
  } finally {
    clearTimeout(timer)
    // Do not admit a snapshot caused by (or arriving after) the final abort.
    for (const call of inFlight) {
      if (!call.done) call.close()
    }
  }
}

/** Coordinate all references under one deadline without consuming messages or stopping work. */
export async function coordinateWait(
  plan: WaitPlan,
  {
    agentId,
    signal,
    dispatch,
    wait,
    controllerJobs,
  }: Pick<ToolContext, 'agentId' | 'signal' | 'dispatch' | 'wait' | 'controllerJobs'>,
): Promise<WaitResult> {
  const deadline = Date.now() + plan.timeoutMs
  const { ledger } = wait
  for (const id of plan.subagents) {
    if (ledger.get(id) === undefined) {
      throw new CoreError('target_invalid', `no subagent ${id} is known to this host`, {
        reason: 'subagent_unknown',
        id,
      })
    }
  }

  const calls: WaitCall[] = []
  let local: WaitCall | undefined
  let held: PromiseWithResolvers<void> | undefined
  let messageBeforeDeadline = false
  let expired = false
  let resume: (() => void) | undefined
  const wake = (): void => {
    const parked = resume
    resume = undefined
    parked?.()
  }
  const remaining = (): number => (expired ? 0 : deadline - Date.now())
  const beforeDispatch = (call: WaitCall): number => {
    if (signal.aborted || call.controller.signal.aborted) {
      throw new CoreError('cancelled', 'wait was stopped before dispatch', {
        reason: 'cancelled',
        dispatched: false,
      })
    }
    const budget = remaining()
    if (budget > 0) return budget
    call.close()
    throw new CoreError('timeout', 'wait budget expired before dispatch', {
      reason: 'budget_expired',
    })
  }
  const ready = (): boolean => {
    // A child-only wait cannot return ready before its local slot is admitted.
    if (local !== undefined && !local.sent) return false
    const any = plan.mode === 'any'
    for (const job of plan.jobs) {
      if ((TERMINAL_JOB[job.status] === true) === any) return any
    }
    for (const id of plan.subagents) {
      const entry = ledger.get(id)
      if ((entry !== undefined && entry.status !== 'running') === any) return any
    }
    return !any
  }

  let decision: Outcome | Failure | undefined
  let offLedger: (() => void) | undefined
  let offMessage: (() => void) | undefined
  const timer = setTimeout(
    () => {
      expired = true
      wake()
    },
    Math.max(0, remaining()),
  )
  timer.unref?.()
  signal.addEventListener('abort', wake, { once: true })
  try {
    if (plan.subagents.size > 0) offLedger = ledger.onChange(wake)
    if (plan.jobs.some((job) => !job.node)) controllerJobs?.listeners.add(wake)
    offMessage = wait.onMessage(agentId, () => {
      // Record receipt before the rest of synchronous delivery can cross the deadline.
      messageBeforeDeadline ||= remaining() > 0
      wake()
    })

    if (!signal.aborted) {
      if (plan.nodes.size > 0) {
        const agent = agentIdentity(agentId)
        for (const [node, destination] of plan.nodes) {
          const { routes, jobs, target } = destination
          const service = destinationService(node, target, 'wait')
          const call = new WaitCall(async (request) => {
            const result = await runInSlot(
              routes[0],
              service,
              request.controller.signal,
              (binding, markDispatched) => {
                // Every other planned reference on this node must also remain authorized.
                for (let i = 1; i < routes.length; i += 1) routes[i].check()
                const timeout = beforeDispatch(request)
                const ids = [...jobs.keys()]
                markDispatched?.()
                request.sent = true
                return wait.requestNode(
                  node,
                  { ids, mode: plan.mode, timeout_ms: timeout },
                  {
                    deadlineMs: timeout + TRANSPORT_SLACK_MS,
                    signal: request.controller.signal,
                    ...(agent === undefined ? {} : { agent }),
                    ...(binding === undefined ? {} : { binding }),
                  },
                )
              },
            )
            if (!request.accepting) return
            for (const { id, status } of result.jobs) {
              const job = jobs.get(id)
              if (job !== undefined) job.status = status
            }
          }, wake)
          calls.push(call)
        }
      } else if (dispatch !== undefined) {
        local = new WaitCall(
          (call) =>
            runInSlot(
              dispatch,
              LOCAL_WAIT_SERVICE,
              // Withdraw a queued lease before a sibling can synchronously release capacity.
              AbortSignal.any([signal, call.controller.signal]),
              (_binding, mark) => {
                beforeDispatch(call)
                mark?.()
                call.sent = true
                held = Promise.withResolvers<void>()
                wake()
                return held.promise
              },
            ),
          wake,
        )
      }
    }

    for (;;) {
      if (signal.aborted) {
        decision = 'cancelled'
        break
      }
      const failure = calls.find((call) => call.failure !== undefined)?.failure ?? local?.failure
      if (failure !== undefined) {
        decision = failure
        break
      }
      if (ready()) {
        decision = 'ready'
        break
      }
      if (messageBeforeDeadline || remaining() <= 0) {
        decision = messageBeforeDeadline ? 'message' : 'timeout'
        break
      }
      const parked = Promise.withResolvers<void>()
      resume = parked.resolve
      // oxlint-disable-next-line no-await-in-loop -- Each wake re-evaluates the current wait state before parking again.
      await parked.promise
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', wake)
    offLedger?.()
    controllerJobs?.listeners.delete(wake)
    offMessage?.()
    if (local !== undefined && !local.done) {
      if (
        held !== undefined &&
        (decision === 'ready' || decision === 'timeout' || decision === 'message')
      ) {
        held.resolve()
      } else {
        local.close()
        held?.reject(
          new CoreError('cancelled', 'local wait was cancelled', { reason: 'cancelled' }),
        )
      }
      await local.settled
    }
    if (calls.length > 0) await stopNodes(calls, decision === 'timeout')
  }

  if (typeof decision !== 'string') throw decision.error
  // A snapshot delivered during cleanup may satisfy the wait; cancellation still wins.
  if (decision === 'timeout' || decision === 'message') {
    if (signal.aborted) decision = 'cancelled'
    else if (ready()) decision = 'ready'
  }

  const subagents: WaitSubagentRow[] = []
  const pendingSubagents: string[] = []
  for (const id of plan.subagents) {
    const entry = ledger.get(id)
    const status = entry?.status ?? 'running'
    subagents.push({
      id,
      status,
      ...(entry?.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
    })
    if (status === 'running') pendingSubagents.push(id)
  }
  return {
    outcome: decision,
    jobs: plan.jobs,
    subagents,
    pendingJobs: plan.jobs.filter((job) => TERMINAL_JOB[job.status] !== true),
    pendingSubagents,
  }
}
