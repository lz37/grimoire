import { describe, expect, it, vi } from 'vitest'

import { BudgetError, ProgramBudget } from '#arcanist/runtime/budget'

import type { ProgramBudgetOptions } from '#arcanist/runtime/budget'

function makeBudget(overrides: Partial<ProgramBudgetOptions> = {}): ProgramBudget {
  return new ProgramBudget({
    maxCalls: 100,
    maxBytes: 1_000,
    perAgent: 4,
    perNode: 4,
    perService: 4,
    ...overrides,
  })
}

async function budgetError(promise: Promise<unknown>): Promise<BudgetError> {
  let failure: unknown
  try {
    await promise
  } catch (error) {
    failure = error
  }
  if (!(failure instanceof BudgetError)) {
    throw new Error(`expected BudgetError, got ${String(failure)}`)
  }
  return failure
}

function budgetErrorSync(action: () => void): BudgetError {
  try {
    action()
  } catch (error) {
    if (error instanceof BudgetError) return error
    throw error
  }
  throw new Error('expected BudgetError')
}

describe('ProgramBudget ceilings', () => {
  it('admits exactly the call ceiling and rejects one over', async () => {
    const budget = makeBudget({ maxCalls: 2 })
    try {
      const first = await budget.acquire({ agent: 'a' })
      first.complete(1)
      const second = await budget.acquire({ agent: 'a' })
      second.complete(1)
      const rejected = await budgetError(budget.acquire({ agent: 'a' }))
      expect(rejected.code).toBe('calls')
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.running).toBe(0)
      expect(snapshot.rejected).toBe(1)
      expect(snapshot.bytes).toBe(2)
    } finally {
      budget.close()
    }
  })

  it('accounts the byte ceiling exactly at the limit and rejects reservation or completion over it', async () => {
    const budget = makeBudget({ maxBytes: 10 })
    const strict = makeBudget({ maxBytes: 5 })
    try {
      const first = await budget.acquire({ agent: 'a', bytes: 6 })
      first.complete(4)
      // 4 used + 6 reserved sits exactly at the ceiling, so admission succeeds.
      const second = await budget.acquire({ agent: 'a', bytes: 6 })
      const overReserve = await budgetError(budget.acquire({ agent: 'b', bytes: 1 }))
      expect(overReserve.code).toBe('bytes')
      expect(budget.snapshot().rejected).toBe(1)
      second.complete(6)
      let snapshot = budget.snapshot()
      expect(snapshot.bytes).toBe(10)
      expect(snapshot.reservedBytes).toBe(0)
      expect(snapshot.completed).toBe(2)
      const overFull = await budgetError(budget.acquire({ agent: 'c', bytes: 1 }))
      expect(overFull.code).toBe('bytes')

      // An unreserved completion that exceeds the ceiling is settled first, then rejected.
      const atLimit = await strict.acquire({ agent: 'a' })
      atLimit.complete(5)
      const over = await strict.acquire({ agent: 'a' })
      const overErr = await budgetError(Promise.resolve().then(() => over.complete(1)))
      expect(overErr.code).toBe('bytes')
      expect(budgetErrorSync(() => over.release()).code).toBe('lease')
      snapshot = strict.snapshot()
      expect(snapshot.bytes).toBe(6)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.running).toBe(0)
      expect(snapshot.calls).toBe(2)
    } finally {
      budget.close()
      strict.close()
    }
  })

  it('queues exactly at per-agent, per-node and per-service concurrency instead of rejecting', async () => {
    const budget = makeBudget({ perAgent: 1, perNode: 1, perService: 1 })
    try {
      const first = await budget.acquire({ agent: 'a', node: 'n', service: 's' })
      let snapshot = budget.snapshot()
      expect(snapshot.running).toBe(1)
      expect(snapshot.agents['a']).toMatchObject({ running: 1, peak: 1, calls: 1 })
      expect(snapshot.nodes['n']).toMatchObject({ running: 1, peak: 1, calls: 1 })
      expect(snapshot.services['s']).toMatchObject({ running: 1, peak: 1, calls: 1 })

      const secondPromise = budget.acquire({ agent: 'a', node: 'n', service: 's' })
      let secondDone = false
      const second = secondPromise.then((lease) => {
        secondDone = true
        return lease
      })
      await Promise.resolve()
      snapshot = budget.snapshot()
      expect(secondDone).toBe(false)
      expect(snapshot.queued).toBe(1)
      expect(snapshot.rejected).toBe(0)
      expect(snapshot.calls).toBe(1)

      first.complete(2)
      const secondLease = await second
      snapshot = budget.snapshot()
      expect(secondDone).toBe(true)
      expect(snapshot.queued).toBe(0)
      expect(snapshot.agents['a']).toMatchObject({ running: 1, peak: 1, calls: 2 })
      expect(snapshot.nodes['n']).toMatchObject({ running: 1, peak: 1, calls: 2 })
      expect(snapshot.services['s']).toMatchObject({ running: 1, peak: 1, calls: 2 })
      secondLease.complete(1)
      expect(budget.snapshot().running).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('rejects a queued call that would exceed the call ceiling once a slot frees', async () => {
    const budget = makeBudget({ maxCalls: 2, perAgent: 1, perNode: 1, perService: 1 })
    try {
      const first = await budget.acquire({ agent: 'a', node: 'n', service: 's' })
      const queuedA = budgetError(budget.acquire({ agent: 'a', node: 'n', service: 's' }))
      const queuedB = budget.acquire({ agent: 'b', node: 'n', service: 's' })
      first.complete(1)
      const b = await queuedB
      const aErr = await queuedA
      expect(aErr.code).toBe('calls')
      b.complete(1)
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.rejected).toBe(1)
      expect(snapshot.running).toBe(0)
    } finally {
      budget.close()
    }
  })
})

describe('ProgramBudget concurrency and fairness', () => {
  it('counts exact node and service concurrency across independent agents', async () => {
    const budget = makeBudget({ perAgent: 1, perNode: 2, perService: 2 })
    try {
      const b = await budget.acquire({ agent: 'b', node: 'n', service: 's' })
      const a = await budget.acquire({ agent: 'a', node: 'n', service: 's' })
      let snapshot = budget.snapshot()
      expect(snapshot.agents['a']).toMatchObject({ running: 1, peak: 1 })
      expect(snapshot.agents['b']).toMatchObject({ running: 1, peak: 1 })
      expect(snapshot.nodes['n']).toMatchObject({ running: 2, peak: 2 })
      expect(snapshot.services['s']).toMatchObject({ running: 2, peak: 2 })

      const thirdPromise = budget.acquire({ agent: 'c', node: 'n', service: 's' })
      let thirdDone = false
      const third = thirdPromise.then((lease) => {
        thirdDone = true
        return lease
      })
      await Promise.resolve()
      expect(thirdDone).toBe(false)
      expect(budget.snapshot().queued).toBe(1)

      a.complete(4)
      const c = await third
      snapshot = budget.snapshot()
      expect(thirdDone).toBe(true)
      expect(snapshot.nodes['n']).toMatchObject({ running: 2, peak: 2, calls: 3 })
      expect(snapshot.services['s']).toMatchObject({ running: 2, peak: 2, calls: 3 })
      expect(snapshot.agents['c']).toMatchObject({ running: 1, peak: 1, calls: 1 })
      c.complete(4)
      b.complete(4)
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.completed).toBe(3)
      expect(snapshot.bytes).toBe(12)
      expect(snapshot.running).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('does not let slow B or a blocked queue stop an independent agent', async () => {
    const budget = makeBudget({ perAgent: 1, perNode: 1, perService: 1 })
    try {
      const slow = await budget.acquire({ agent: 'b', node: 'slow', service: 'svc' })
      let waitingDone = false
      const waitingPromise = budget.acquire({ agent: 'c', node: 'slow', service: 'svc' })
      const waiting = waitingPromise.then((lease) => {
        waitingDone = true
        return lease
      })
      const fast = await budget.acquire({ agent: 'a', node: 'fast', service: 'svc-2' })
      expect(budget.snapshot().queued).toBe(1)
      fast.complete(2)
      await Promise.resolve()
      expect(waitingDone).toBe(false)
      expect(slow.cancelled).toBe(false)

      slow.complete(2)
      const waitingLease = await waiting
      expect(waitingDone).toBe(true)
      waitingLease.complete(2)
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.completed).toBe(3)
      expect(snapshot.queued).toBe(0)
      expect(snapshot.queuedPeak).toBe(1)
      expect(snapshot.queuedTotal).toBe(1)
    } finally {
      budget.close()
    }
  })

  it('serves the second agent before the first agent can monopolize a contended key', async () => {
    const budget = makeBudget({ perAgent: 1, perNode: 1, perService: 1 })
    try {
      const a1 = await budget.acquire({ agent: 'a', node: 'n', service: 's' })
      let a2Done = false
      const a2Promise = budget.acquire({ agent: 'a', node: 'n', service: 's' })
      const a2 = a2Promise.then((lease) => {
        a2Done = true
        return lease
      })
      const b1 = budget.acquire({ agent: 'b', node: 'n', service: 's' })
      expect(budget.snapshot().queued).toBe(2)

      a1.complete(1)
      const bLease = await b1
      await Promise.resolve()
      expect(a2Done).toBe(false)
      expect(budget.snapshot().queued).toBe(1)
      expect(budget.snapshot().agents['b']?.running).toBe(1)

      bLease.complete(1)
      const a2Lease = await a2
      expect(a2Done).toBe(true)
      a2Lease.complete(1)
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.completed).toBe(3)
      expect(snapshot.running).toBe(0)
      expect(snapshot.queued).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('measures queue depth and peak while granting on event barriers', async () => {
    const budget = makeBudget({ perAgent: 1, perNode: 1, perService: 1 })
    try {
      const a1 = await budget.acquire({ agent: 'a', node: 'n', service: 's' })
      const a2 = budget.acquire({ agent: 'a', node: 'n', service: 's' })
      const a3 = budget.acquire({ agent: 'a', node: 'n', service: 's' })
      const b1 = budget.acquire({ agent: 'b', node: 'n', service: 's' })
      let snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(3)
      expect(snapshot.queuedPeak).toBe(3)
      expect(snapshot.queuedTotal).toBe(3)
      expect(snapshot.calls).toBe(1)

      a1.complete(1)
      const bLease = await b1
      snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(2)
      expect(snapshot.queuedPeak).toBe(3)
      expect(snapshot.agents['a']?.running).toBe(0)
      expect(snapshot.agents['b']?.running).toBe(1)

      bLease.complete(1)
      const a2Lease = await a2
      a2Lease.complete(1)
      const a3Lease = await a3
      a3Lease.complete(1)
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(4)
      expect(snapshot.completed).toBe(4)
      expect(snapshot.running).toBe(0)
      expect(snapshot.queued).toBe(0)
      expect(snapshot.agents['a']).toMatchObject({
        running: 0,
        peak: 1,
        calls: 3,
        bytes: 3,
        cancelled: 0,
      })
      expect(snapshot.agents['b']).toMatchObject({
        running: 0,
        peak: 1,
        calls: 1,
        bytes: 1,
        cancelled: 0,
      })
      expect(snapshot.nodes['n']).toMatchObject({ peak: 1, calls: 4 })
      expect(snapshot.services['s']).toMatchObject({ peak: 1, calls: 4 })
    } finally {
      budget.close()
    }
  })
})

describe('ProgramBudget cancellation, timeout and accounting', () => {
  it('rejects repeated and invalid settlements without double-counting', async () => {
    const budget = makeBudget({ maxCalls: 2, maxBytes: 100 })
    try {
      const first = await budget.acquire({ agent: 'a', bytes: 5 })
      first.complete(3)
      const settled = budget.snapshot()
      expect(settled.calls).toBe(1)
      expect(settled.completed).toBe(1)
      expect(settled.bytes).toBe(3)
      expect(settled.reservedBytes).toBe(0)
      expect(budgetErrorSync(() => first.complete(1)).code).toBe('lease')
      expect(budgetErrorSync(() => first.release()).code).toBe('lease')
      expect(budget.snapshot()).toEqual(settled)

      const second = await budget.acquire({ agent: 'a', bytes: 7 })
      const live = budget.snapshot()
      expect(live.calls).toBe(2)
      expect(live.running).toBe(1)
      expect(live.reservedBytes).toBe(7)
      expect(budgetErrorSync(() => second.complete(-1)).code).toBe('lease')
      expect(budgetErrorSync(() => second.complete(Number.NaN)).code).toBe('lease')
      expect(budget.snapshot()).toEqual(live)

      second.release()
      const released = budget.snapshot()
      expect(released.calls).toBe(2)
      expect(released.dispatched).toBe(0)
      expect(released.withdrawn).toBe(1)
      expect(released.completed).toBe(1)
      expect(released.running).toBe(0)
      expect(released.reservedBytes).toBe(0)
      expect(budgetErrorSync(() => second.release()).code).toBe('lease')
      expect(budgetErrorSync(() => second.complete(0)).code).toBe('lease')
      expect(budget.snapshot()).toEqual(released)

      const overCalls = await budgetError(budget.acquire({ agent: 'b' }))
      expect(overCalls.code).toBe('calls')
      expect(budget.snapshot().calls).toBe(2)
    } finally {
      budget.close()
    }
  })

  it('aborts an accepted lease without releasing its slot until settlement', async () => {
    const budget = makeBudget({ perAgent: 1 })
    try {
      const call = new AbortController()
      const lease = await budget.acquire({ agent: 'a', signal: call.signal })
      lease.markDispatched()
      expect(lease.signal.aborted).toBe(false)
      call.abort()
      expect(lease.signal.aborted).toBe(true)
      expect(lease.cancelled).toBe(true)
      let snapshot = budget.snapshot()
      expect(snapshot.running).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      let nextDone = false
      const nextPromise = budget.acquire({ agent: 'a' })
      const next = nextPromise.then((granted) => {
        nextDone = true
        return granted
      })
      await Promise.resolve()
      expect(nextDone).toBe(false)
      lease.complete(1)
      const nextLease = await next
      expect(nextDone).toBe(true)
      expect(budget.snapshot().cancelledDispatched).toBe(1)
      nextLease.markDispatched()
      nextLease.complete(1)

      const active = await budget.acquire({ agent: 'b' })
      const queued = budgetError(budget.acquire({ agent: 'b' }))
      budget.close()
      expect(active.signal.aborted).toBe(true)
      expect(active.cancelled).toBe(true)
      const closeError = await queued
      expect(closeError.code).toBe('closed')
      snapshot = budget.snapshot()
      expect(snapshot.closed).toBe(true)
      expect(snapshot.aborted).toBe(true)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.cancelled).toBe(3)
      expect(snapshot.running).toBe(1)
      active.release()
      expect(budget.snapshot().running).toBe(0)
      const after = await budgetError(budget.acquire({ agent: 'a' }))
      expect(after.code).toBe('closed')
    } finally {
      budget.close()
    }
  })

  it('cancels queued calls without dispatching or leaking queue capacity', async () => {
    const budget = makeBudget({ perAgent: 1 })
    try {
      const holder = await budget.acquire({ agent: 'a' })
      const cancel = new AbortController()
      const queued = budgetError(budget.acquire({ agent: 'a', signal: cancel.signal }))
      await Promise.resolve()
      let snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(1)
      expect(snapshot.queuedPeak).toBe(1)
      expect(snapshot.queuedTotal).toBe(1)
      cancel.abort()
      const error = await queued
      expect(error.code).toBe('aborted')
      snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(0)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      expect(snapshot.calls).toBe(1)

      const alreadyAborted = new AbortController()
      alreadyAborted.abort()
      const preCancelled = await budgetError(
        budget.acquire({ agent: 'b', signal: alreadyAborted.signal }),
      )
      expect(preCancelled.code).toBe('aborted')
      expect(budget.snapshot().cancelledQueued).toBe(2)
      expect(budget.snapshot().calls).toBe(1)

      holder.complete(2)
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(0)
      expect(snapshot.bytes).toBe(2)
      expect(snapshot.agents['a']).toMatchObject({ peak: 1, calls: 1, cancelled: 1 })
      expect(snapshot.agents['b']).toMatchObject({ peak: 0, calls: 0, cancelled: 1 })
    } finally {
      budget.close()
    }
  })

  it('exposes budget.signal and aborts active and queued calls on the overall signal', async () => {
    const overall = new AbortController()
    const budget = makeBudget({ signal: overall.signal, perAgent: 1 })
    try {
      expect(budget.signal.aborted).toBe(false)
      const active = await budget.acquire({ agent: 'a' })
      active.markDispatched()
      const queued = budgetError(budget.acquire({ agent: 'a' }))
      overall.abort()
      expect(budget.signal.aborted).toBe(true)
      expect(active.signal.aborted).toBe(true)
      expect(active.cancelled).toBe(true)
      const error = await queued
      expect(error.code).toBe('aborted')
      const after = await budgetError(budget.acquire({ agent: 'b' }))
      expect(after.code).toBe('aborted')
      const snapshot = budget.snapshot()
      expect(snapshot.closed).toBe(true)
      expect(snapshot.aborted).toBe(true)
      expect(snapshot.timedOut).toBe(false)
      expect(snapshot.rejected).toBe(1)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.cancelled).toBe(2)
      active.release()
      expect(budget.snapshot().running).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('times out queued and active work exactly at the overall deadline and refuses later calls', async () => {
    vi.useFakeTimers()
    const budget = makeBudget({ deadlineMs: 100, perAgent: 1 })
    try {
      const active = await budget.acquire({ agent: 'a' })
      active.markDispatched()
      const queued = budgetError(budget.acquire({ agent: 'a' }))
      expect(budget.snapshot().queued).toBe(1)
      vi.advanceTimersByTime(99)
      expect(budget.snapshot().timedOut).toBe(false)
      expect(budget.snapshot().closed).toBe(false)
      expect(budget.signal.aborted).toBe(false)
      expect(budget.snapshot().queued).toBe(1)
      vi.advanceTimersByTime(1)
      const error = await queued
      expect(error.code).toBe('timeout')
      expect(active.signal.aborted).toBe(true)
      expect(active.cancelled).toBe(true)
      let snapshot = budget.snapshot()
      expect(snapshot.timedOut).toBe(true)
      expect(snapshot.closed).toBe(true)
      expect(snapshot.aborted).toBe(true)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.cancelled).toBe(2)
      expect(snapshot.running).toBe(1)
      const later = await budgetError(budget.acquire({ agent: 'b' }))
      expect(later.code).toBe('timeout')
      active.release()
      snapshot = budget.snapshot()
      expect(snapshot.running).toBe(0)
      budget.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks dispatch once and distinguishes withdrawal before dispatch', async () => {
    const budget = makeBudget()
    const call = new AbortController()
    const withdrawnCall = new AbortController()
    try {
      const lease = await budget.acquire({
        agent: 'a',
        node: 'n',
        service: 's',
        signal: call.signal,
      })
      expect(budget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 0,
        completed: 0,
        running: 1,
        withdrawn: 0,
        cancelled: 0,
      })
      lease.markDispatched()
      lease.markDispatched()
      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.agents['a']).toMatchObject({ dispatched: 1, withdrawn: 0 })
      expect(snapshot.nodes['n']).toMatchObject({ dispatched: 1, withdrawn: 0 })
      expect(snapshot.services['s']).toMatchObject({ dispatched: 1, withdrawn: 0 })

      call.abort()
      expect(lease.cancelled).toBe(true)
      expect(() => lease.markDispatched()).not.toThrow()
      snapshot = budget.snapshot()
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      lease.complete(0)
      expect(budget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 1,
        completed: 1,
        running: 0,
        withdrawn: 0,
        cancelledDispatched: 1,
      })

      const withdrawnLease = await budget.acquire({
        agent: 'b',
        node: 'n',
        service: 's',
        signal: withdrawnCall.signal,
      })
      withdrawnCall.abort()
      expect(withdrawnLease.cancelled).toBe(true)
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.cancelled).toBe(2)
      expect(snapshot.agents['b']).toMatchObject({ withdrawn: 1, cancelled: 1 })
      expect(budgetErrorSync(() => withdrawnLease.markDispatched()).code).toBe('aborted')
      expect(budget.snapshot().dispatched).toBe(1)
      withdrawnLease.release()
      snapshot = budget.snapshot()
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelled).toBe(2)
      expect(snapshot.running).toBe(0)

      const releasedLease = await budget.acquire({ agent: 'c' })
      releasedLease.release()
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(2)
      expect(snapshot.cancelledQueued).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(1)
      expect(snapshot.cancelled).toBe(3)
      expect(budgetErrorSync(() => releasedLease.markDispatched()).code).toBe('lease')
      expect(budget.snapshot().dispatched).toBe(1)
    } finally {
      budget.close()
    }
  })

  it('waits on events without timers or polling', async () => {
    const budget = makeBudget({ perAgent: 1 })
    const holder = await budget.acquire({ agent: 'a' })
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      let resolved = false
      const queuedPromise = budget.acquire({ agent: 'a' })
      const queued = queuedPromise.then((lease) => {
        resolved = true
        return lease
      })
      // oxlint-disable-next-line no-await-in-loop -- each microtask turn checks that no timer-backed waiter resolved
      for (let step = 0; step < 5; step += 1) await Promise.resolve()
      expect(resolved).toBe(false)
      expect(timerSpy).not.toHaveBeenCalled()
      expect(budget.snapshot().queued).toBe(1)
      holder.complete(0)
      const lease = await queued
      expect(resolved).toBe(true)
      expect(timerSpy).not.toHaveBeenCalled()
      lease.complete(0)
    } finally {
      timerSpy.mockRestore()
      budget.close()
    }
  })
})
