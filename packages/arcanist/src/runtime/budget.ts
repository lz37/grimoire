/** Bounded trusted calls for one program: ceilings, per-key concurrency, fair waiting and accounting. */

/** Why a budget refused a call, cancelled it, or rejected a lease operation. */
export type BudgetErrorCode = 'aborted' | 'timeout' | 'calls' | 'bytes' | 'closed' | 'lease'

/** One typed budget failure; callers map `code` onto their own surface. */
export class BudgetError extends Error {
  readonly code: BudgetErrorCode

  constructor(code: BudgetErrorCode, message: string) {
    super(message)
    this.name = 'BudgetError'
    this.code = code
  }
}

/** The ceilings and overall lifetime of one trusted program. */
export interface ProgramBudgetOptions {
  /** Overall cancellation; aborting it refuses new calls and cancels pending ones. */
  readonly signal?: AbortSignal
  /** Overall deadline in milliseconds from construction. */
  readonly deadlineMs?: number
  /** Maximum calls admitted over the program's life. */
  readonly maxCalls: number
  /** Maximum result bytes accumulated by completed calls over the program's life. */
  readonly maxBytes: number
  /** Maximum concurrently admitted calls for one Agent. */
  readonly perAgent: number
  /** Maximum concurrently admitted calls for one node. */
  readonly perNode: number
  /** Maximum concurrently admitted calls for one service. */
  readonly perService: number
}

/** One call asking to run under a program budget. */
export interface BudgetRequest {
  readonly agent: string
  readonly node?: string
  readonly service?: string
  /** Call-scoped cancellation; merged with the program's overall signal. */
  readonly signal?: AbortSignal
  /**
   * Bytes reserved at admission, so a known-size call cannot start when it
   * would exceed the byte ceiling. Completed calls settle their actual bytes.
   */
  readonly bytes?: number
}

/** The accounting record for one Agent, node, or service. */
export interface BudgetKeySnapshot {
  readonly running: number
  readonly peak: number
  readonly calls: number
  readonly dispatched: number
  readonly withdrawn: number
  readonly bytes: number
  readonly cancelled: number
}

/** A point-in-time read of a program budget's measurements. */
export interface BudgetSnapshot {
  readonly closed: boolean
  readonly aborted: boolean
  readonly timedOut: boolean
  /** Calls admitted (holding or having held a slot), including aborted or revoked ones. */
  readonly calls: number
  /** Admitted calls marked as dispatching, counted at most once per lease. */
  readonly dispatched: number
  /** Calls settled with `complete`. */
  readonly completed: number
  /** Calls admitted and not yet settled. */
  readonly running: number
  /** Calls waiting for capacity right now. */
  readonly queued: number
  readonly queuedPeak: number
  readonly queuedTotal: number
  /** Calls refused before dispatch by a ceiling or a closed program. */
  readonly rejected: number
  /** Total cancelled or withdrawn calls: queued + withdrawn before dispatch + dispatched cancellations. */
  readonly cancelled: number
  readonly cancelledQueued: number
  /** Admitted calls terminated before dispatch without completing (released or cancelled). */
  readonly withdrawn: number
  /** Admitted calls cancelled after `markDispatched`, before settlement. */
  readonly cancelledDispatched: number
  readonly bytes: number
  readonly reservedBytes: number
  readonly maxCalls: number
  readonly maxBytes: number
  readonly agents: Readonly<Record<string, BudgetKeySnapshot>>
  readonly nodes: Readonly<Record<string, BudgetKeySnapshot>>
  readonly services: Readonly<Record<string, BudgetKeySnapshot>>
}

/** One accepted call's view of the budget. */
export interface BudgetLease {
  readonly agent: string
  readonly node: string | undefined
  readonly service: string | undefined
  /** Aborted when the program or this call is cancelled. */
  readonly signal: AbortSignal
  /** True after the call's signal aborted while the lease was held. */
  readonly cancelled: boolean
  /**
   * Mark this admitted slot as dispatching one authorized operation.
   *
   * Call after the live authority recheck and just before sending. Repeated
   * calls count at most once. Marking a lease that was already settled without
   * dispatching throws `BudgetError('lease')`; marking one cancelled before
   * dispatch throws `BudgetError('aborted')`.
   */
  markDispatched(): void
  /**
   * Settle once, account the call's result bytes and release its slots.
   *
   * The lease is released even when the settled total exceeds `maxBytes`; that
   * case throws `BudgetError('bytes')` after accounting. Misuse (settling twice,
   * or a negative or non-finite count) throws `BudgetError('lease')` without
   * changing state.
   */
  complete(bytes?: number): void
  /** Settle once and release the slots without accounting result bytes. */
  release(): void
}

interface KeyState {
  running: number
  peak: number
  calls: number
  dispatched: number
  withdrawn: number
  bytes: number
  cancelled: number
}

interface NormalizedRequest {
  readonly agent: string
  readonly node: string | undefined
  readonly service: string | undefined
  readonly signal: AbortSignal | undefined
  readonly bytes: number
}

interface Waiter {
  readonly request: NormalizedRequest
  readonly seq: number
  readonly resolve: (lease: BudgetLease) => void
  readonly reject: (error: BudgetError) => void
  cleanup: () => void
}

interface ActiveLease {
  readonly request: NormalizedRequest
  readonly controller: AbortController
  cancelled: boolean
  dispatched: boolean
  withdrawn: boolean
  settled: boolean
  cleanup: () => void
}

type EndCode = 'aborted' | 'closed' | 'timeout'
type CeilingDenial = 'calls' | 'bytes'

function nonNegativeCeiling(name: string, value: number, integer: boolean): void {
  if (value !== Number.POSITIVE_INFINITY && (!Number.isFinite(value) || value < 0)) {
    throw new RangeError(`${name} must be a non-negative number`)
  }
  if (integer && Number.isFinite(value) && !Number.isInteger(value)) {
    throw new RangeError(`${name} must be an integer`)
  }
}

function keyState(map: Map<string, KeyState>, key: string): KeyState {
  let state = map.get(key)
  if (state === undefined) {
    state = {
      running: 0,
      peak: 0,
      calls: 0,
      dispatched: 0,
      withdrawn: 0,
      bytes: 0,
      cancelled: 0,
    }
    map.set(key, state)
  }
  return state
}

function keySnapshots(map: Map<string, KeyState>): Record<string, BudgetKeySnapshot> {
  const entries = [...map.entries()].sort(([left], [right]) => left.localeCompare(right))
  const result: Record<string, BudgetKeySnapshot> = {}
  for (const [key, state] of entries) {
    result[key] = {
      running: state.running,
      peak: state.peak,
      calls: state.calls,
      dispatched: state.dispatched,
      withdrawn: state.withdrawn,
      bytes: state.bytes,
      cancelled: state.cancelled,
    }
  }
  return result
}

/**
 * One program's bounded call budget.
 *
 * Admission happens before dispatch and after authorization. Waiting is
 * event-driven; no polls or worker loops run. A request whose Agent, node and
 * service still have capacity starts immediately even when another request is
 * waiting on a different saturated key. Queued requests are chosen from the
 * grantable ones by least-recently-granted Agent, then arrival order, so one
 * Agent cannot starve another and a blocked key does not stall the queue.
 */
export class ProgramBudget {
  private readonly maxCalls: number
  private readonly maxBytes: number
  private readonly perAgent: number
  private readonly perNode: number
  private readonly perService: number
  private readonly controller = new AbortController()
  private readonly agents = new Map<string, KeyState>()
  private readonly nodes = new Map<string, KeyState>()
  private readonly services = new Map<string, KeyState>()
  private readonly active = new Set<ActiveLease>()
  private readonly queue: Waiter[] = []
  private readonly lastTurn = new Map<string, number>()
  private readonly timer: NodeJS.Timeout | undefined
  private removeOverallListener: (() => void) | undefined
  private admittedCalls = 0
  private dispatched = 0
  private completed = 0
  private rejected = 0
  private cancelledQueued = 0
  private withdrawn = 0
  private cancelledDispatched = 0
  private queuedPeak = 0
  private queuedTotal = 0
  private usedBytes = 0
  private reservedBytes = 0
  private turn = 0
  private seq = 0
  private endCode: EndCode | undefined
  private draining = false
  private timedOut = false

  constructor(options: ProgramBudgetOptions) {
    nonNegativeCeiling('maxCalls', options.maxCalls, true)
    nonNegativeCeiling('maxBytes', options.maxBytes, false)
    if (!Number.isInteger(options.perAgent) || options.perAgent < 1) {
      throw new RangeError('perAgent must be a positive integer')
    }
    if (!Number.isInteger(options.perNode) || options.perNode < 1) {
      throw new RangeError('perNode must be a positive integer')
    }
    if (!Number.isInteger(options.perService) || options.perService < 1) {
      throw new RangeError('perService must be a positive integer')
    }
    if (
      options.deadlineMs !== undefined &&
      (!Number.isFinite(options.deadlineMs) || options.deadlineMs < 0)
    ) {
      throw new RangeError('deadlineMs must be a non-negative finite number')
    }
    this.maxCalls = options.maxCalls
    this.maxBytes = options.maxBytes
    this.perAgent = options.perAgent
    this.perNode = options.perNode
    this.perService = options.perService

    const signal = options.signal
    if (signal !== undefined) {
      if (signal.aborted) {
        this.end('aborted')
      } else {
        const onAbort = (): void => this.end('aborted')
        signal.addEventListener('abort', onAbort, { once: true })
        this.removeOverallListener = () => signal.removeEventListener('abort', onAbort)
      }
    }
    if (this.endCode === undefined && options.deadlineMs !== undefined) {
      const deadlineMs = options.deadlineMs
      const timer = setTimeout(() => {
        this.timedOut = true
        this.end('timeout')
      }, deadlineMs)
      timer.unref?.()
      this.timer = timer
    }
  }

  /** The overall signal, already aborted once the program has ended. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Ask for one call slot. Call this after authorization and before dispatch;
   * the caller rechecks authorization after the returned promise settles.
   */
  async acquire(input: BudgetRequest): Promise<BudgetLease> {
    if (typeof input.agent !== 'string' || input.agent.length === 0) {
      throw new RangeError('agent must be a non-empty string')
    }
    if (input.bytes !== undefined && (!Number.isFinite(input.bytes) || input.bytes < 0)) {
      throw new RangeError('bytes must be a non-negative finite number')
    }
    const request: NormalizedRequest = {
      agent: input.agent,
      node: input.node,
      service: input.service,
      signal: input.signal,
      bytes: input.bytes ?? 0,
    }
    if (this.endCode !== undefined || this.draining) {
      // A new request after shutdown was never queued or admitted.
      this.rejected += 1
      throw this.endError()
    }
    if (request.signal?.aborted === true) {
      this.noteQueuedCancellation(request)
      throw new BudgetError('aborted', 'budget call was cancelled before admission')
    }
    const denial = this.ceilingDenial(request)
    if (denial !== undefined) {
      this.rejected += 1
      throw this.ceilingError(denial)
    }
    if (this.hasCapacity(request)) {
      return this.grant(request)
    }
    return this.enqueue(request)
  }

  /** A consistent point-in-time record of limits, usage, peaks and queues. */
  snapshot(): BudgetSnapshot {
    return {
      closed: this.endCode !== undefined,
      aborted: this.controller.signal.aborted,
      timedOut: this.timedOut,
      calls: this.admittedCalls,
      dispatched: this.dispatched,
      completed: this.completed,
      running: this.active.size,
      queued: this.queue.length,
      queuedPeak: this.queuedPeak,
      queuedTotal: this.queuedTotal,
      rejected: this.rejected,
      cancelled: this.cancelledQueued + this.withdrawn + this.cancelledDispatched,
      cancelledQueued: this.cancelledQueued,
      withdrawn: this.withdrawn,
      cancelledDispatched: this.cancelledDispatched,
      bytes: this.usedBytes,
      reservedBytes: this.reservedBytes,
      maxCalls: this.maxCalls,
      maxBytes: this.maxBytes,
      agents: keySnapshots(this.agents),
      nodes: keySnapshots(this.nodes),
      services: keySnapshots(this.services),
    }
  }

  /** Seal admission without cancelling operations already holding slots. */
  sealAdmission(): number {
    this.draining = true
    const pending = this.queue.length
    this.cancelWaiting(this.endError())
    return pending
  }

  /** End the program early: refuse new calls and cancel queued and active ones. */
  close(): void {
    this.end('closed')
  }

  private enqueue(request: NormalizedRequest): Promise<BudgetLease> {
    const { promise, resolve, reject } = Promise.withResolvers<BudgetLease>()
    const waiter: Waiter = {
      request,
      seq: this.seq++,
      resolve,
      reject,
      cleanup: () => {},
    }
    const signal = request.signal
    if (signal !== undefined) {
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter)
        if (index < 0) return
        this.queue.splice(index, 1)
        waiter.cleanup()
        this.noteQueuedCancellation(request)
        reject(new BudgetError('aborted', 'budget call was cancelled while queued'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    this.queue.push(waiter)
    this.queuedTotal += 1
    if (this.queue.length > this.queuedPeak) this.queuedPeak = this.queue.length
    return promise
  }

  private grant(request: NormalizedRequest): BudgetLease {
    this.admittedCalls += 1
    this.reservedBytes += request.bytes
    const agent = keyState(this.agents, request.agent)
    agent.running += 1
    agent.calls += 1
    if (agent.running > agent.peak) agent.peak = agent.running
    if (request.node !== undefined) {
      const node = keyState(this.nodes, request.node)
      node.running += 1
      node.calls += 1
      if (node.running > node.peak) node.peak = node.running
    }
    if (request.service !== undefined) {
      const service = keyState(this.services, request.service)
      service.running += 1
      service.calls += 1
      if (service.running > service.peak) service.peak = service.running
    }
    this.turn += 1
    this.lastTurn.set(request.agent, this.turn)

    const state: ActiveLease = {
      request,
      controller: new AbortController(),
      cancelled: false,
      dispatched: false,
      withdrawn: false,
      settled: false,
      cleanup: () => {},
    }
    const signal = request.signal
    if (signal !== undefined) {
      if (signal.aborted) {
        this.markCancelled(state)
      } else {
        const onAbort = (): void => {
          if (state.settled) return
          this.markCancelled(state)
          state.controller.abort(new BudgetError('aborted', 'budget call was cancelled'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        state.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
    }
    this.active.add(state)

    const lease: BudgetLease = {
      agent: request.agent,
      node: request.node,
      service: request.service,
      get signal() {
        return state.controller.signal
      },
      get cancelled() {
        return state.cancelled
      },
      markDispatched: () => {
        if (state.dispatched) return
        if (state.settled) {
          throw new BudgetError('lease', 'budget lease was already settled')
        }
        if (state.cancelled) {
          throw new BudgetError('aborted', 'budget call was cancelled before dispatch')
        }
        state.dispatched = true
        this.dispatched += 1
        keyState(this.agents, request.agent).dispatched += 1
        if (request.node !== undefined) keyState(this.nodes, request.node).dispatched += 1
        if (request.service !== undefined) keyState(this.services, request.service).dispatched += 1
      },
      complete: (bytes?: number) => {
        if (state.settled) {
          throw new BudgetError('lease', 'budget lease was already settled')
        }
        if (bytes !== undefined && (!Number.isFinite(bytes) || bytes < 0)) {
          throw new BudgetError('lease', 'byte count must be a non-negative finite number')
        }
        this.settle(state, bytes)
      },
      release: () => {
        if (state.settled) {
          throw new BudgetError('lease', 'budget lease was already settled')
        }
        this.settle(state, undefined)
      },
    }
    return lease
  }

  private markCancelled(state: ActiveLease): void {
    if (state.cancelled || state.settled) return
    state.cancelled = true
    this.cancelKey(state.request)
    if (state.dispatched) this.cancelledDispatched += 1
    else this.withdraw(state)
  }

  private withdraw(state: ActiveLease): void {
    if (state.dispatched || state.withdrawn) return
    state.withdrawn = true
    this.withdrawn += 1
    const request = state.request
    keyState(this.agents, request.agent).withdrawn += 1
    if (request.node !== undefined) keyState(this.nodes, request.node).withdrawn += 1
    if (request.service !== undefined) keyState(this.services, request.service).withdrawn += 1
  }

  private settle(state: ActiveLease, bytes: number | undefined): void {
    state.settled = true
    state.cleanup()
    this.active.delete(state)
    const request = state.request
    this.reservedBytes -= request.bytes
    const agent = keyState(this.agents, request.agent)
    agent.running -= 1
    if (request.node !== undefined) {
      keyState(this.nodes, request.node).running -= 1
    }
    if (request.service !== undefined) {
      keyState(this.services, request.service).running -= 1
    }
    if (bytes === undefined) {
      this.withdraw(state)
    } else {
      this.completed += 1
      this.usedBytes += bytes
      agent.bytes += bytes
      if (request.node !== undefined) keyState(this.nodes, request.node).bytes += bytes
      if (request.service !== undefined) keyState(this.services, request.service).bytes += bytes
    }
    this.drain()
    if (bytes !== undefined && this.usedBytes > this.maxBytes) {
      throw new BudgetError(
        'bytes',
        `program byte budget exceeded: ${this.usedBytes} > ${this.maxBytes}`,
      )
    }
  }

  private drain(): void {
    if (this.endCode !== undefined) return
    for (;;) {
      let chosen = -1
      let chosenTurn = Number.POSITIVE_INFINITY
      let chosenSeq = Number.POSITIVE_INFINITY
      for (let index = 0; index < this.queue.length;) {
        const waiter = this.queue[index]
        if (waiter === undefined) break
        if (waiter.request.signal?.aborted === true) {
          this.queue.splice(index, 1)
          waiter.cleanup()
          this.noteQueuedCancellation(waiter.request)
          waiter.reject(new BudgetError('aborted', 'budget call was cancelled while queued'))
          continue
        }
        const denial = this.ceilingDenial(waiter.request)
        if (denial !== undefined) {
          this.queue.splice(index, 1)
          waiter.cleanup()
          this.rejected += 1
          waiter.reject(this.ceilingError(denial))
          continue
        }
        if (!this.hasCapacity(waiter.request)) {
          index += 1
          continue
        }
        const turn = this.lastTurn.get(waiter.request.agent) ?? 0
        if (turn < chosenTurn || (turn === chosenTurn && waiter.seq < chosenSeq)) {
          chosen = index
          chosenTurn = turn
          chosenSeq = waiter.seq
        }
        index += 1
      }
      if (chosen < 0) return
      const [waiter] = this.queue.splice(chosen, 1)
      if (waiter === undefined) return
      waiter.cleanup()
      waiter.resolve(this.grant(waiter.request))
    }
  }

  private ceilingDenial(request: NormalizedRequest): CeilingDenial | undefined {
    if (this.admittedCalls + 1 > this.maxCalls) return 'calls'
    if (this.usedBytes + this.reservedBytes + request.bytes > this.maxBytes) return 'bytes'
    return undefined
  }

  private ceilingError(denial: CeilingDenial): BudgetError {
    return denial === 'calls'
      ? new BudgetError('calls', `program call budget exceeded: ${this.maxCalls}`)
      : new BudgetError('bytes', `program byte budget exceeded: ${this.maxBytes}`)
  }

  private hasCapacity(request: NormalizedRequest): boolean {
    if ((this.agents.get(request.agent)?.running ?? 0) >= this.perAgent) return false
    if (
      request.node !== undefined &&
      (this.nodes.get(request.node)?.running ?? 0) >= this.perNode
    ) {
      return false
    }
    if (
      request.service !== undefined &&
      (this.services.get(request.service)?.running ?? 0) >= this.perService
    ) {
      return false
    }
    return true
  }

  private noteQueuedCancellation(request: NormalizedRequest): void {
    this.cancelledQueued += 1
    this.cancelKey(request)
  }

  private cancelKey(request: NormalizedRequest): void {
    keyState(this.agents, request.agent).cancelled += 1
    if (request.node !== undefined) keyState(this.nodes, request.node).cancelled += 1
    if (request.service !== undefined) keyState(this.services, request.service).cancelled += 1
  }

  private end(code: EndCode): void {
    if (this.endCode !== undefined) return
    this.endCode = code
    clearTimeout(this.timer)
    this.removeOverallListener?.()
    this.removeOverallListener = undefined
    const error = this.endError()
    this.controller.abort(error)
    this.cancelWaiting(error)
    for (const state of this.active) {
      this.markCancelled(state)
      state.controller.abort(error)
    }
  }

  private cancelWaiting(error: BudgetError): void {
    for (const waiter of this.queue) {
      waiter.cleanup()
      this.noteQueuedCancellation(waiter.request)
      waiter.reject(error)
    }
    this.queue.length = 0
  }

  private endError(): BudgetError {
    if (this.endCode === 'timeout') {
      return new BudgetError('timeout', 'program budget deadline exceeded')
    }
    if (this.endCode === 'closed' || (this.draining && !this.endCode)) {
      return new BudgetError('closed', 'program budget is closed')
    }
    return new BudgetError('aborted', 'program budget was aborted')
  }
}
