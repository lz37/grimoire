import { ActivationLedger, ProgramBudget } from 'arcanist'
import { METHOD_JOB_WAIT, SigilError } from 'sigil'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import { runWaitTool } from './wait-fixture.js'

import type { JobStatus, JobWaitParams, JobWaitResult, SigilRequestOptions } from 'sigil'

interface Request {
  readonly node: string
  readonly params: JobWaitParams
  readonly options: SigilRequestOptions
}

function jobWaitParams(value: unknown): JobWaitParams {
  if (typeof value !== 'object' || value === null) {
    throw new Error('job.wait params were not an object')
  }
  const ids = 'ids' in value ? value.ids : undefined
  if (!Array.isArray(ids)) throw new Error('job.wait ids were not an array')
  const checkedIds = Array.from(ids, (id: unknown) => {
    if (typeof id !== 'string') throw new Error('job.wait ids must be strings')
    return id
  })
  const mode = 'mode' in value ? value.mode : undefined
  if (mode !== 'all' && mode !== 'any') throw new Error('job.wait mode was not all or any')
  const timeout = 'timeout_ms' in value ? value.timeout_ms : undefined
  if (typeof timeout !== 'number') throw new Error('job.wait timeout_ms was not a number')
  return { ids: checkedIds, mode, timeout_ms: timeout }
}

function scenario(reply: (request: Request) => Promise<JobWaitResult>) {
  const calls: Request[] = []
  const ledger = new ActivationLedger()
  const broker = new HostBroker()
  const wait = createWaitPort({
    ledger,
    broker,
    hub: {
      async request<Result>(
        node: string,
        method: string,
        params: unknown,
        options: SigilRequestOptions = {},
      ): Promise<Result> {
        expect(method).toBe(METHOD_JOB_WAIT)
        const call = { node, params: jobWaitParams(params), options }
        calls.push(call)
        const value: unknown = await reply(call)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake hub answers the caller's requested Result type
        return value as Result
      },
    },
  })
  return { calls, ledger, broker, wait }
}

function snapshot(
  ids: readonly string[],
  statuses: readonly JobStatus[],
  timedOut = false,
): JobWaitResult {
  const jobs = ids.map((id, index) => ({
    id,
    kind: 'bash' as const,
    label: 'test job',
    status: statuses[index],
    started_at: 0,
    bytes: 0,
    lines: 0,
  }))
  return {
    jobs,
    pending: jobs.flatMap(({ id, status }) =>
      status === 'running' || status === 'stopping' ? [id] : [],
    ),
    timed_out: timedOut,
  }
}

function afterAbort(call: Request, answer: JobWaitResult): Promise<JobWaitResult> {
  const signal = call.options.signal
  if (signal === undefined) throw new Error('the request must be cancellable')
  const { promise, resolve } = Promise.withResolvers<JobWaitResult>()
  signal.addEventListener('abort', () => resolve(answer), { once: true })
  return promise
}

function afterDelay(delay: number, answer: JobWaitResult): Promise<JobWaitResult> {
  const { promise, resolve } = Promise.withResolvers<JobWaitResult>()
  setTimeout(() => resolve(answer), delay)
  return promise
}

const alpha = { target: 'node:alpha', id: '1' }
const beta = { target: 'node:beta', id: '2' }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('wait through the dsh transport adapter', () => {
  it('sends each node its own unique IDs and returns rows in the original order', async () => {
    const { wait, calls } = scenario(async ({ node, params: { ids } }) =>
      snapshot(
        ids,
        ids.map(() => (node === 'alpha' ? 'completed' : 'killed')),
      ),
    )
    const result = await runWaitTool(wait, 'parent', {
      jobs: [alpha, { ...beta, id: '1' }, alpha, { ...alpha, id: '3' }],
      timeout_ms: 200,
    })

    expect(result.value).toMatchObject({
      outcome: 'ready',
      jobs: [
        { ...alpha, node: 'alpha', status: 'completed' },
        { ...beta, id: '1', node: 'beta', status: 'killed' },
        { ...alpha, id: '3', node: 'alpha', status: 'completed' },
      ],
      pendingJobs: [],
    })
    expect(calls.map(({ node, params }) => ({ node, params }))).toEqual([
      { node: 'alpha', params: { ids: ['1', '3'], mode: 'all', timeout_ms: 200 } },
      { node: 'beta', params: { ids: ['1'], mode: 'all', timeout_ms: 200 } },
    ])
    expect(calls[0]?.options).toMatchObject({
      agent: 'parent',
      binding: { node_id: 'alpha-id' },
      deadlineMs: 5_200,
    })
  })

  it.each([
    { mode: 'all', statuses: ['running', 'running'], outcome: 'timeout', pending: ['1', '3'] },
    { mode: 'all', statuses: ['completed', 'running'], outcome: 'timeout', pending: ['3'] },
    { mode: 'all', statuses: ['completed', 'failed'], outcome: 'ready', pending: [] },
    { mode: 'any', statuses: ['completed', 'running'], outcome: 'ready', pending: ['3'] },
  ] as const)(
    'interprets $mode snapshots arriving within delivery grace ($statuses)',
    async (row) => {
      const { wait, calls } = scenario(({ params }) =>
        afterDelay(
          params.timeout_ms + 10,
          snapshot(params.ids, row.statuses, row.outcome === 'timeout'),
        ),
      )
      const settling = runWaitTool(wait, 'parent', {
        jobs: [alpha, { ...alpha, id: '3' }],
        mode: row.mode,
        timeout_ms: 100,
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(calls[0]?.options.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(10)

      expect((await settling).value).toMatchObject({
        outcome: row.outcome,
        jobs: row.statuses.map((status, index) => ({
          ...alpha,
          id: index === 0 ? '1' : '3',
          status,
        })),
        pendingJobs: row.pending.map((id) => ({ ...alpha, id })),
      })
      expect(calls[0]?.options.signal?.aborted).toBe(false)
    },
  )

  it('gives the node the full remaining budget without needing a completion message', async () => {
    const { wait, calls } = scenario(({ params }) =>
      afterDelay(150, snapshot(params.ids, ['completed'])),
    )
    const settling = runWaitTool(wait, 'parent', { jobs: [alpha], timeout_ms: 200 })
    await vi.advanceTimersByTimeAsync(150)
    expect((await settling).value).toMatchObject({ outcome: 'ready', pendingJobs: [] })
    expect(calls[0]?.params.timeout_ms).toBe(200)
  })

  it('cancels a queued destination at expiry and ignores snapshots caused by the final abort', async () => {
    const budget = new ProgramBudget({
      maxCalls: 5,
      maxBytes: 4096,
      perAgent: 1,
      perNode: 1,
      perService: 1,
    })
    const { wait, calls } = scenario(async (call) =>
      afterAbort(call, snapshot(call.params.ids, ['completed'])),
    )
    const settling = runWaitTool(
      wait,
      'parent',
      { jobs: [alpha, beta], timeout_ms: 25 },
      { budget },
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(budget.snapshot()).toMatchObject({ running: 1, queued: 1 })

    await vi.advanceTimersByTimeAsync(25)
    expect(budget.snapshot()).toMatchObject({ running: 1, queued: 0, cancelledQueued: 1 })
    expect(calls[0]?.options.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(calls[0]?.options.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(calls.map(({ node }) => node)).toEqual(['alpha'])
    expect(calls[0]?.options.signal?.aborted).toBe(true)
    expect((await settling).value).toMatchObject({
      outcome: 'timeout',
      jobs: [
        { ...alpha, status: 'unknown' },
        { ...beta, status: 'unknown' },
      ],
      pendingJobs: [alpha, beta],
    })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0 })
  })

  it('stops watching the remaining node for any without stopping its job', async () => {
    const { wait, calls } = scenario(async (call) =>
      call.node === 'alpha'
        ? snapshot(call.params.ids, ['completed'])
        : afterAbort(call, snapshot(call.params.ids, ['running'])),
    )
    const result = await runWaitTool(wait, 'parent', { jobs: [alpha, beta], mode: 'any' })
    expect(result.value).toMatchObject({
      outcome: 'ready',
      jobs: [
        { ...alpha, status: 'completed' },
        { ...beta, status: 'running' },
      ],
      pendingJobs: [beta],
    })
    expect(calls.find((call) => call.node === 'beta')?.options.signal?.aborted).toBe(true)
    expect(calls.find((call) => call.node === 'alpha')?.options.signal?.aborted).toBe(false)
  })

  it.each(['message', 'cancelled'] as const)(
    'stops the node request on %s but reports its pending job',
    async (outcome) => {
      const caller = new AbortController()
      const { wait, calls, broker } = scenario(async (call) =>
        afterAbort(call, snapshot(call.params.ids, ['running'])),
      )
      const settling = runWaitTool(wait, 'parent', { jobs: [alpha] }, { signal: caller.signal })
      await vi.advanceTimersByTimeAsync(0)
      broker.announce('parent')
      if (outcome === 'cancelled') caller.abort()

      expect((await settling).value).toMatchObject({ outcome, pendingJobs: [alpha] })
      expect(calls[0]?.options.signal?.aborted).toBe(true)
    },
  )

  it('keeps cancellation over a terminal node reply during timeout grace', async () => {
    const caller = new AbortController()
    const { wait } = scenario(({ params }) =>
      afterDelay(params.timeout_ms + 10, snapshot(params.ids, ['completed'])),
    )
    const settling = runWaitTool(
      wait,
      'parent',
      { jobs: [alpha], timeout_ms: 50 },
      { signal: caller.signal },
    )
    await vi.advanceTimersByTimeAsync(50)
    caller.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect((await settling).value).toMatchObject({ outcome: 'cancelled', pendingJobs: [] })
  })

  it('interrupts the node when message delivery starts before the deadline but finishes after it', async () => {
    const { wait, broker, calls } = scenario(async (call) =>
      afterAbort(call, snapshot(call.params.ids, ['running'])),
    )
    const timeout = 25
    const settling = runWaitTool(wait, 'parent', { jobs: [alpha], timeout_ms: timeout })
    await vi.advanceTimersByTimeAsync(timeout - 1)

    // The later recipient runs in the same broker dispatch, before the wait resumes.
    const off = broker.onAnnounce('parent', () => {
      vi.setSystemTime(Date.now() + 2)
    })
    broker.announce('parent')
    off()
    await vi.advanceTimersByTimeAsync(0)

    expect(calls[0]?.options.signal?.aborted).toBe(true)
    expect((await settling).value).toMatchObject({ outcome: 'message', pendingJobs: [alpha] })
  })

  it('gives a deadline priority over a simultaneous message', async () => {
    const { wait, broker, calls } = scenario(({ params }) =>
      afterDelay(params.timeout_ms + 10, snapshot(params.ids, ['running'], true)),
    )
    setTimeout(() => broker.announce('parent'), 25)
    const settling = runWaitTool(wait, 'parent', { jobs: [alpha], timeout_ms: 25 })
    await vi.advanceTimersByTimeAsync(35)
    expect((await settling).value).toMatchObject({ outcome: 'timeout', pendingJobs: [alpha] })
    expect(calls[0]?.options.signal?.aborted).toBe(false)
  })

  it('reports a failed node request rather than readiness and cancels the other live requests', async () => {
    const complete = Promise.withResolvers<JobWaitResult>()
    const fail = Promise.withResolvers<JobWaitResult>()
    const { wait, calls } = scenario(async (call) => {
      if (call.node === 'alpha') return complete.promise
      if (call.node === 'beta') return fail.promise
      return afterAbort(call, snapshot(call.params.ids, ['running']))
    })
    const settling = runWaitTool(wait, 'parent', {
      mode: 'any',
      jobs: [alpha, beta, { target: 'node:gamma', id: '3' }],
    })
    await vi.advanceTimersByTimeAsync(0)
    complete.resolve(snapshot(['1'], ['completed']))
    fail.reject(new SigilError('node_offline', 'beta is offline'))
    const result = await settling
    expect(result.isError).toBe(true)
    expect(result.value).toMatchObject({ code: 'node_offline' })
    expect(result.text).toContain('beta is offline')
    expect(calls.find((call) => call.node === 'gamma')?.options.signal?.aborted).toBe(true)
  })
})

describe('wait through host lifecycle events', () => {
  it('fails an unknown child before it sends an otherwise valid node wait', async () => {
    const { wait, calls } = scenario(async ({ params }) => snapshot(params.ids, ['completed']))
    const result = await runWaitTool(wait, 'parent', { jobs: [alpha], subagents: ['missing'] })
    expect(result.isError).toBe(true)
    expect(result.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'subagent_unknown', id: 'missing' },
    })
    expect(calls).toEqual([])
  })

  it('wakes a child-only wait on settlement, not on a message for another Agent', async () => {
    const { wait, calls, broker, ledger } = scenario(async ({ params }) =>
      snapshot(params.ids, ['running']),
    )
    const child = ledger.begin('child', 'parent')
    let answered = false
    const settling = runWaitTool(wait, 'parent', {
      subagents: ['child', 'child'],
      timeout_ms: 100,
    }).then((answer) => {
      answered = true
      return answer
    })
    broker.announce('another-agent')
    await vi.advanceTimersByTimeAsync(0)
    expect(answered).toBe(false)
    ledger.settle(child, { stopReason: 'completed' })

    expect((await settling).value).toMatchObject({
      outcome: 'ready',
      subagents: [{ id: 'child', status: 'completed', stopReason: 'completed' }],
      pendingSubagents: [],
    })
    expect(calls).toEqual([])
  })

  it('keeps waiting under all until both the child and the node finish', async () => {
    const job = Promise.withResolvers<JobWaitResult>()
    const { wait, ledger } = scenario(async () => job.promise)
    const child = ledger.begin('child', 'parent')
    let answered = false
    const settling = runWaitTool(wait, 'parent', { jobs: [alpha], subagents: ['child'] }).then(
      (answer) => {
        answered = true
        return answer
      },
    )
    ledger.settle(child, { stopReason: 'completed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(answered).toBe(false)
    job.resolve(snapshot(['1'], ['completed']))

    expect((await settling).value).toMatchObject({
      outcome: 'ready',
      jobs: [{ ...alpha, status: 'completed' }],
      subagents: [{ id: 'child', status: 'completed' }],
      pendingJobs: [],
      pendingSubagents: [],
    })
  })

  it('prefers a settled child to its completion message without consuming the message', async () => {
    const { wait, ledger, broker } = scenario(async (call) =>
      afterAbort(call, snapshot(call.params.ids, ['running'])),
    )
    const child = ledger.begin('child', 'parent')
    const independentlyDelivered = vi.fn()
    const off = broker.onAnnounce('parent', independentlyDelivered)
    const settling = runWaitTool(wait, 'parent', {
      jobs: [alpha],
      subagents: ['child'],
      mode: 'any',
    })
    await vi.advanceTimersByTimeAsync(0)
    ledger.settle(child, { stopReason: 'completed' })
    broker.announce('parent')

    expect((await settling).value).toMatchObject({
      outcome: 'ready',
      pendingJobs: [alpha],
      subagents: [{ id: 'child', status: 'completed', stopReason: 'completed' }],
      pendingSubagents: [],
    })
    expect(independentlyDelivered).toHaveBeenCalledTimes(1)
    off()
  })

  it('answers message without admitting a queued child-only wait', async () => {
    const budget = new ProgramBudget({
      maxCalls: 5,
      maxBytes: 4096,
      perAgent: 1,
      perNode: 1,
      perService: 1,
    })
    const occupied = await budget.acquire({ agent: 'parent', service: 'occupied' })
    const { wait, calls, ledger, broker } = scenario(async ({ params }) =>
      snapshot(params.ids, ['running']),
    )
    const child = ledger.begin('child', 'parent')
    const settling = runWaitTool(wait, 'parent', { subagents: ['child'] }, { budget })
    await vi.advanceTimersByTimeAsync(0)
    expect(budget.snapshot().queued).toBe(1)
    ledger.settle(child, { stopReason: 'completed' })
    broker.announce('parent')

    expect((await settling).value).toMatchObject({
      outcome: 'message',
      subagents: [{ id: 'child', status: 'completed' }],
      pendingSubagents: [],
    })
    expect(budget.snapshot()).toMatchObject({ cancelledQueued: 1, queued: 0, calls: 1 })
    expect(calls).toEqual([])
    occupied.complete(0)
  })

  it('releases both lifecycle subscriptions after timeout', async () => {
    const { wait, broker, ledger, calls } = scenario(async ({ params }) =>
      snapshot(params.ids, ['running']),
    )
    ledger.begin('child', 'parent')
    const subscribed = new Set<() => void>()
    const track = (unsubscribe: () => void): (() => void) => {
      subscribed.add(unsubscribe)
      return () => {
        subscribed.delete(unsubscribe)
        unsubscribe()
      }
    }
    const settling = runWaitTool(
      {
        ...wait,
        ledger: {
          get: (id) => ledger.get(id),
          onChange: (listener) => track(ledger.onChange(listener)),
        },
        onMessage: (id, listener) => track(broker.onAnnounce(id, listener)),
      },
      'parent',
      { subagents: ['child'], timeout_ms: 25 },
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribed.size).toBe(2)
    await vi.advanceTimersByTimeAsync(25)

    expect((await settling).value).toMatchObject({
      outcome: 'timeout',
      pendingSubagents: ['child'],
    })
    expect(subscribed.size).toBe(0)
    expect(calls).toEqual([])
  })
})
