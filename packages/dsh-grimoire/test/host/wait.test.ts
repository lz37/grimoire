import { CoreError } from 'arcanist'
import { describe, expect, it, vi } from 'vitest'

import { ActivationLedger } from '#dsh-grimoire/host/activation'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import type { WaitInput } from 'arcanist'
import type { RequestBinding, SigilHub } from 'sigil'

/** One recorded `job.wait` call. */
interface Call {
  readonly node: string
  readonly ids: readonly string[]
  readonly mode: string
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
  readonly agent: string | undefined
  readonly binding: RequestBinding | undefined
  readonly fields: readonly string[]
}

/** A node that answers `job.wait` through one scripted handler. */
function fakeHub(
  answer: (
    node: string,
    ids: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<unknown>,
): { readonly hub: Pick<SigilHub, 'request'>; readonly calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    hub: {
      async request<Result = unknown>(
        node: string,
        method: string,
        params: unknown,
        options?: {
          readonly signal?: AbortSignal
          readonly deadlineMs?: number
          readonly agent?: string
          readonly binding?: RequestBinding
        },
      ): Promise<Result> {
        expect(method).toBe('job.wait')
        const wire = params as {
          readonly ids: readonly string[]
          readonly mode: string
          readonly timeout_ms: number
        }
        calls.push({
          node,
          ids: wire.ids,
          mode: wire.mode,
          timeoutMs: wire.timeout_ms,
          signal: options?.signal,
          agent: options?.agent,
          binding: options?.binding,
          fields: Object.keys(wire),
        })
        return (await answer(node, wire.ids, options?.signal)) as Result
      },
    },
  }
}

/** An answer that waits for the request's own stop before reporting current state. */
function stopAnswer(
  node: string,
  ids: readonly string[],
  signal: AbortSignal | undefined,
  then: unknown,
): Promise<unknown> {
  if (signal === undefined) return Promise.resolve(then)
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(then), { once: true })
  })
}

function input(overrides: Partial<WaitInput> = {}): WaitInput {
  return {
    agentId: 'agent-1',
    jobs: [],
    subagents: [],
    mode: 'all',
    timeoutMs: 200,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/** One wait destination slot supplied by the core. */
type WaitRun = NonNullable<WaitInput['run']>

/** One local subagent-only wait slot supplied by the core. */
type WaitRunLocal = NonNullable<WaitInput['runLocal']>

describe('wait port: node fan-out', () => {
  it('calls job.wait once per node, groups ids, and merges all answers', async () => {
    const { hub, calls } = fakeHub(async (node, ids) =>
      node === 'alpha'
        ? { jobs: ids.map((id) => ({ id, status: 'completed' })), pending: [], timed_out: false }
        : { jobs: ids.map((id) => ({ id, status: 'killed' })), pending: [], timed_out: false },
    )
    const ledger = new ActivationLedger()
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })

    const result = await port.settle(
      input({
        mode: 'all',
        jobs: [
          { target: 'node:alpha', node: 'alpha', id: '1' },
          { target: 'ws:beta', node: 'beta', id: '2' },
          { target: 'node:alpha', node: 'alpha', id: '3' },
        ],
      }),
    )

    expect(result.outcome).toBe('ready')
    expect(result.jobs).toEqual([
      { target: 'node:alpha', node: 'alpha', id: '1', status: 'completed' },
      { target: 'ws:beta', node: 'beta', id: '2', status: 'killed' },
      { target: 'node:alpha', node: 'alpha', id: '3', status: 'completed' },
    ])
    expect(result.pendingJobs).toEqual([])
    // One call per node, each carrying only its own ids in request order.
    expect(calls.map((call) => call.node).sort()).toEqual(['alpha', 'beta'])
    expect(calls.find((call) => call.node === 'alpha')?.ids).toEqual(['1', '3'])
    expect(calls.every((call) => call.mode === 'all')).toBe(true)
    expect(calls.every((call) => call.timeoutMs > 0)).toBe(true)
    // Internal fields such as node or target never travel to `job.wait`.
    expect(calls.every((call) => call.fields.join(',') === 'ids,mode,timeout_ms')).toBe(true)
  })

  it('dedupes one node and id by the first target spelling and keeps same ids on another node', async () => {
    const { hub, calls } = fakeHub(async (node, ids) =>
      node === 'alpha'
        ? { jobs: ids.map((id) => ({ id, status: 'completed' })), pending: [] }
        : { jobs: ids.map((id) => ({ id, status: 'killed' })), pending: [] },
    )
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })

    const result = await port.settle(
      input({
        mode: 'all',
        jobs: [
          { target: 'ws:proj', node: 'alpha', id: '1' },
          { target: 'node:alpha', node: 'alpha', id: '1' },
          { target: 'node:alpha', node: 'alpha', id: '2' },
          { target: 'ws:other', node: 'beta', id: '1' },
        ],
      }),
    )

    expect(result.outcome).toBe('ready')
    expect(result.jobs).toEqual([
      { target: 'ws:proj', node: 'alpha', id: '1', status: 'completed' },
      { target: 'node:alpha', node: 'alpha', id: '2', status: 'completed' },
      { target: 'ws:other', node: 'beta', id: '1', status: 'killed' },
    ])
    expect(calls.find((call) => call.node === 'alpha')?.ids).toEqual(['1', '2'])
    expect(calls.find((call) => call.node === 'beta')?.ids).toEqual(['1'])
  })

  it('reports a pending row and a timeout when the budget expires', async () => {
    vi.useFakeTimers()
    try {
      const { hub, calls } = fakeHub(async (_node, ids) => ({
        jobs: ids.map((id) => ({ id, status: 'running' })),
        pending: [...ids],
        timed_out: true,
      }))
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })

      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 25,
          jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
        }),
      )
      await vi.advanceTimersByTimeAsync(25)
      const result = await settling

      expect(calls[0]?.timeoutMs).toBe(25)
      expect(result.outcome).toBe('timeout')
      expect(result.jobs).toEqual([
        { target: 'ws:proj', node: 'alpha', id: '1', status: 'running' },
      ])
      expect(result.pendingJobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the last node snapshot when a timed-out wait would otherwise abort it', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      let aborted = false
      let wireTimeoutMs = 0
      const hub: Pick<SigilHub, 'request'> = {
        async request<Result = unknown>(
          _node: string,
          method: string,
          params: unknown,
          options?: {
            readonly signal?: AbortSignal
            readonly deadlineMs?: number
            readonly agent?: string
            readonly binding?: RequestBinding
          },
        ): Promise<Result> {
          expect(method).toBe('job.wait')
          calls += 1
          const wire = params as {
            readonly ids: readonly string[]
            readonly timeout_ms: number
          }
          wireTimeoutMs = wire.timeout_ms
          const { promise, resolve, reject } = Promise.withResolvers<Result>()
          const timer = setTimeout(() => {
            resolve({
              jobs: wire.ids.map((id) => ({ id, status: 'running' })),
              pending: [...wire.ids],
              timed_out: true,
            } as Result)
          }, wire.timeout_ms + 10)
          options?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true
              clearTimeout(timer)
              reject(new Error('cancelled'))
            },
            { once: true },
          )
          return await promise
        },
      }
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 300,
          jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
        }),
      )
      let settled = false
      void settling.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(299)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(10)
      const result = await settling

      expect(calls).toBe(1)
      expect(wireTimeoutMs).toBe(300)
      expect(aborted).toBe(false)
      expect(result.outcome).toBe('timeout')
      expect(result.jobs).toEqual([
        { target: 'node:alpha', node: 'alpha', id: '1', status: 'running' },
      ])
      expect(result.pendingJobs).toEqual([{ target: 'node:alpha', node: 'alpha', id: '1' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-evaluates all and any from snapshots delivered during timeout grace', async () => {
    vi.useFakeTimers()
    try {
      const cases = [
        {
          mode: 'all' as const,
          statuses: ['completed', 'completed'] as const,
          expected: 'ready',
        },
        {
          mode: 'all' as const,
          statuses: ['completed', 'running'] as const,
          expected: 'timeout',
        },
        {
          mode: 'any' as const,
          statuses: ['completed', 'running'] as const,
          expected: 'ready',
        },
      ]
      for (const entry of cases) {
        const { hub, calls } = fakeHub(async (_node, ids) => {
          const timeout = calls.at(-1)?.timeoutMs ?? 0
          const { promise, resolve } = Promise.withResolvers<unknown>()
          setTimeout(
            () =>
              resolve({
                jobs: ids.map((id, index) => ({
                  id,
                  status: entry.statuses[index] ?? 'running',
                })),
                pending: ids.filter((_, index) => entry.statuses[index] === 'running'),
                timed_out: false,
              }),
            timeout + 10,
          )
          return await promise
        })
        const port = createWaitPort({
          hub,
          ledger: new ActivationLedger(),
          broker: new HostBroker(),
        })
        const settling = port.settle(
          input({
            mode: entry.mode,
            timeoutMs: 100,
            jobs: [
              { target: 'node:alpha', node: 'alpha', id: '1' },
              { target: 'node:alpha', node: 'alpha', id: '2' },
            ],
          }),
        )
        await vi.advanceTimersByTimeAsync(110)
        const result = await settling

        expect(calls).toHaveLength(1)
        expect(result.outcome).toBe(entry.expected)
        expect(result.jobs.map((job) => job.status)).toEqual([...entry.statuses])
        expect(result.pendingJobs.map((job) => job.id)).toEqual(
          entry.statuses.flatMap((status, index) => (status === 'running' ? [`${index + 1}`] : [])),
        )
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps cancellation over a late terminal snapshot delivered during timeout grace', async () => {
    vi.useFakeTimers()
    try {
      const caller = new AbortController()
      const { hub, calls } = fakeHub(async (_node, ids) => {
        const timeout = calls.at(-1)?.timeoutMs ?? 0
        const { promise, resolve } = Promise.withResolvers<unknown>()
        setTimeout(
          () =>
            resolve({
              jobs: ids.map((id) => ({ id, status: 'completed' })),
              pending: [],
              timed_out: false,
            }),
          timeout + 10,
        )
        return await promise
      })
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 100,
          signal: caller.signal,
          jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
        }),
      )
      await vi.advanceTimersByTimeAsync(100)
      caller.abort()
      await vi.advanceTimersByTimeAsync(10)
      const result = await settling

      expect(calls).toHaveLength(1)
      expect(result.outcome).toBe('cancelled')
    } finally {
      vi.useRealTimers()
    }
  })

  it('covers a job completing at 150ms within a 200ms wait without an announcement', async () => {
    vi.useFakeTimers()
    try {
      const { hub, calls } = fakeHub(async (_node, ids) => {
        const timeout = calls.at(-1)?.timeoutMs ?? 0
        const { promise, resolve } = Promise.withResolvers<unknown>()
        if (timeout < 150) {
          setTimeout(
            () =>
              resolve({
                jobs: ids.map((id) => ({ id, status: 'running' })),
                pending: [...ids],
                timed_out: true,
              }),
            timeout,
          )
          return await promise
        }
        setTimeout(
          () =>
            resolve({
              jobs: ids.map((id) => ({ id, status: 'completed' })),
              pending: [],
              timed_out: false,
            }),
          150,
        )
        return await promise
      })
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
      let settled = false
      const settling = port
        .settle(
          input({
            mode: 'all',
            timeoutMs: 200,
            jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
          }),
        )
        .then((result) => {
          settled = true
          return result
        })
      await vi.advanceTimersByTimeAsync(149)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const result = await settling

      expect(calls).toHaveLength(1)
      expect(calls[0]?.timeoutMs).toBe(200)
      expect(result.outcome).toBe('ready')
      expect(result.jobs).toEqual([
        { target: 'node:alpha', node: 'alpha', id: '1', status: 'completed' },
      ])
      expect(result.pendingJobs).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('charges per-node slot queueing against the absolute caller budget', async () => {
    vi.useFakeTimers()
    try {
      let timeoutMs: number | undefined
      const hub: Pick<SigilHub, 'request'> = {
        async request<Result = unknown>(_node: string, method: string, params: unknown) {
          expect(method).toBe('job.wait')
          if (
            typeof params !== 'object' ||
            params === null ||
            !('timeout_ms' in params) ||
            typeof params.timeout_ms !== 'number'
          ) {
            throw new Error('missing wait timeout')
          }
          timeoutMs = params.timeout_ms
          return {
            jobs: [{ id: '1', status: 'running' }],
            pending: ['1'],
            timed_out: true,
          } as Result
        },
      }
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
      const run: WaitRun = async <T>(
        _node: string,
        _signal: AbortSignal,
        send: (binding: RequestBinding | undefined) => Promise<T>,
      ): Promise<T> => {
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, 150)
        await promise
        return await send(undefined)
      }

      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 200,
          jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
          run,
        }),
      )
      await vi.advanceTimersByTimeAsync(150)
      await vi.advanceTimersByTimeAsync(50)
      const result = await settling

      expect(timeoutMs).toBe(50)
      expect(result.outcome).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('never sends a second node request when the slot repeats send', async () => {
    const { hub, calls } = fakeHub(async (_node, ids) => ({
      jobs: ids.map((id) => ({ id, status: 'completed' })),
      pending: [],
    }))
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
    const run: WaitRun = async <T>(
      _node: string,
      _signal: AbortSignal,
      send: (binding: RequestBinding | undefined) => Promise<T>,
    ): Promise<T> => {
      const first = send(undefined)
      const second = send(undefined)
      expect(second).toBe(first)
      return await first
    }

    const result = await port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
        run,
      }),
    )

    expect(calls).toHaveLength(1)
    expect(result.outcome).toBe('ready')
  })

  it('aborts a queued slot at the deadline while giving a sent wait bounded delivery grace', async () => {
    vi.useFakeTimers()
    try {
      let alphaAborted = false
      let betaSlotAborted = false
      const hub: Pick<SigilHub, 'request'> = {
        request<Result = unknown>(
          _node: string,
          _method: string,
          _params: unknown,
          options?: { readonly signal?: AbortSignal },
        ): Promise<Result> {
          const { promise, reject } = Promise.withResolvers<Result>()
          options?.signal?.addEventListener(
            'abort',
            () => {
              alphaAborted = true
              reject(new Error('cancelled'))
            },
            { once: true },
          )
          return promise
        },
      }
      const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
      const run: WaitRun = async <T>(
        node: string,
        signal: AbortSignal,
        send: (binding: RequestBinding | undefined) => Promise<T>,
      ): Promise<T> => {
        if (node === 'alpha') return await send(undefined)
        signal.addEventListener(
          'abort',
          () => {
            betaSlotAborted = true
          },
          { once: true },
        )
        const { promise, reject } = Promise.withResolvers<T>()
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        return await promise
      }

      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 25,
          jobs: [
            { target: 'node:alpha', node: 'alpha', id: '1' },
            { target: 'node:beta', node: 'beta', id: '2' },
          ],
          run,
        }),
      )
      let settled = false
      void settling.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(25)
      expect(betaSlotAborted).toBe(true)
      expect(alphaAborted).toBe(false)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const result = await settling

      expect(alphaAborted).toBe(true)
      expect(result.outcome).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns on the first terminal job for any and stops watching the other node', async () => {
    let betaAborted = false
    const { hub } = fakeHub(async (node, ids, signal) => {
      if (node === 'alpha') {
        return { jobs: ids.map((id) => ({ id, status: 'completed' })), pending: [] }
      }
      return stopAnswer(node, ids, signal, {
        jobs: ids.map((id) => ({ id, status: 'running' })),
        pending: [...ids],
      }).then((answer) => {
        betaAborted = true
        return answer
      })
    })
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })

    const result = await port.settle(
      input({
        mode: 'any',
        timeoutMs: 5_000,
        jobs: [
          { target: 'node:alpha', node: 'alpha', id: '1' },
          { target: 'ws:beta', node: 'beta', id: '2' },
        ],
      }),
    )

    expect(result.outcome).toBe('ready')
    expect(result.jobs).toEqual([
      { target: 'node:alpha', node: 'alpha', id: '1', status: 'completed' },
      { target: 'ws:beta', node: 'beta', id: '2', status: 'running' },
    ])
    expect(result.pendingJobs).toEqual([{ target: 'ws:beta', node: 'beta', id: '2' }])
    expect(betaAborted).toBe(true)
  })
})

describe('wait port: interruption', () => {
  it('answers message on a broker event without cancelling the job', async () => {
    let aborted = false
    const { hub } = fakeHub(async (node, ids, signal) =>
      stopAnswer(node, ids, signal, {
        jobs: ids.map((id) => ({ id, status: 'running' })),
        pending: [...ids],
      }).then((answer) => {
        aborted = true
        return answer
      }),
    )
    const broker = new HostBroker()
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker })

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
      }),
    )
    broker.announce('agent-1')
    const result = await settling

    expect(aborted).toBe(true)
    expect(result.outcome).toBe('message')
    expect(result.pendingJobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1' }])
  })

  it('answers cancelled when the caller aborts', async () => {
    const controller = new AbortController()
    const { hub } = fakeHub(async (node, ids, signal) =>
      stopAnswer(node, ids, signal, { jobs: [], pending: [...ids] }),
    )
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
        signal: controller.signal,
      }),
    )
    controller.abort()
    const result = await settling

    expect(result.outcome).toBe('cancelled')
    expect(result.pendingJobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1' }])
  })

  it('stops sibling node waits when one node fails', async () => {
    let betaAborted = false
    const { hub } = fakeHub(async (node, ids, signal) => {
      if (node === 'alpha') throw new Error('alpha is offline')
      return stopAnswer(node, ids, signal, {
        jobs: ids.map((id) => ({ id, status: 'running' })),
        pending: [...ids],
      }).then((answer) => {
        betaAborted = true
        return answer
      })
    })
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })

    await expect(
      port.settle(
        input({
          mode: 'all',
          timeoutMs: 5_000,
          jobs: [
            { target: 'node:alpha', node: 'alpha', id: '1' },
            { target: 'node:beta', node: 'beta', id: '2' },
          ],
        }),
      ),
    ).rejects.toThrow('alpha is offline')
    expect(betaAborted).toBe(true)
  })

  it('refuses an unknown subagent id before waiting', async () => {
    const { hub, calls } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({
      hub,
      ledger: new ActivationLedger(),
      broker: new HostBroker(),
    })

    await expect(
      port.settle(input({ mode: 'any', timeoutMs: 5_000, subagents: ['missing'] })),
    ).rejects.toMatchObject({
      code: 'target_invalid',
      data: { reason: 'subagent_unknown', id: 'missing' },
    })
    expect(calls).toEqual([])
  })

  it('does not interrupt one agent for a message delivered to another', async () => {
    const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    const broker = new HostBroker()
    const port = createWaitPort({ hub, ledger, broker })

    let settled = false
    const settling = port
      .settle(input({ agentId: 'agent-1', mode: 'any', timeoutMs: 5_000, subagents: ['child-1'] }))
      .then((result) => {
        settled = true
        return result
      })
    broker.announce('agent-2')
    await Promise.resolve()
    expect(settled).toBe(false)

    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    expect((await settling).outcome).toBe('ready')
  })

  it('wakes on the subagent ledger and returns ready without a node call', async () => {
    const { hub, calls } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const ledger = new ActivationLedger()
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })

    ledger.begin('child-1', 'parent')
    const settling = port.settle(input({ mode: 'any', timeoutMs: 5_000, subagents: ['child-1'] }))
    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    const result = await settling

    expect(result.outcome).toBe('ready')
    expect(result.subagents).toEqual([
      { id: 'child-1', status: 'completed', stopReason: 'completed' },
    ])
    expect(result.pendingSubagents).toEqual([])
    expect(calls).toEqual([])
  })

  it('waits for both a job and a subagent under all and keeps the job target', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    const jobAnswer = Promise.withResolvers<unknown>()
    const { hub } = fakeHub(async () => jobAnswer.promise)
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
        subagents: ['child-1'],
      }),
    )
    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    await Promise.resolve()
    jobAnswer.resolve({ jobs: [{ id: '1', status: 'completed' }], pending: [] })
    const result = await settling

    expect(result.outcome).toBe('ready')
    expect(result.jobs).toEqual([
      { target: 'ws:proj', node: 'alpha', id: '1', status: 'completed' },
    ])
    expect(result.pendingJobs).toEqual([])
    expect(result.subagents).toEqual([
      { id: 'child-1', status: 'completed', stopReason: 'completed' },
    ])
    expect(result.pendingSubagents).toEqual([])
  })

  it('runs each node wait through the core slot with agent and captured binding, without widening params', async () => {
    const { hub, calls } = fakeHub(async (_node, ids) => ({
      jobs: ids.map((id) => ({ id, status: 'completed' })),
      pending: [],
    }))
    const port = createWaitPort({ hub, ledger: new ActivationLedger(), broker: new HostBroker() })
    const binding: RequestBinding = {
      node_id: 'node-1',
      workspace: 'proj',
      registration: 'reg-1',
    }
    let slot:
      | { readonly node: string; readonly signal: AbortSignal; readonly binding: RequestBinding }
      | undefined
    const run: WaitRun = async <T>(
      node: string,
      signal: AbortSignal,
      send: (binding: RequestBinding | undefined) => Promise<T>,
    ): Promise<T> => {
      slot = { node, signal, binding }
      return await send(binding)
    }

    const result = await port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
        run,
      }),
    )

    expect(result.outcome).toBe('ready')
    expect(slot?.node).toBe('alpha')
    expect(slot?.signal.aborted).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      node: 'alpha',
      ids: ['1'],
      mode: 'all',
      agent: 'agent-1',
      binding,
      fields: ['ids', 'mode', 'timeout_ms'],
    })
  })

  it('stops a queued slot on timeout and never starts the node wait afterwards', async () => {
    vi.useFakeTimers()
    try {
      const { hub, calls } = fakeHub(async () => ({ jobs: [], pending: [] }))
      const port = createWaitPort({
        hub,
        ledger: new ActivationLedger(),
        broker: new HostBroker(),
      })
      let slot:
        | {
            readonly signal: AbortSignal
            readonly send: (binding?: RequestBinding) => Promise<unknown>
          }
        | undefined
      const run: WaitRun = async <T>(
        _node: string,
        signal: AbortSignal,
        send: (binding: RequestBinding | undefined) => Promise<T>,
      ): Promise<T> => {
        slot = { signal, send: (binding) => send(binding) }
        const { promise, reject } = Promise.withResolvers<T>()
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        return await promise
      }

      const settling = port.settle(
        input({
          mode: 'all',
          timeoutMs: 25,
          jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
          run,
        }),
      )
      await vi.advanceTimersByTimeAsync(25)
      const result = await settling

      expect(result.outcome).toBe('timeout')
      if (slot === undefined) throw new Error('wait slot was not called')
      expect(slot.signal.aborted).toBe(true)
      await expect(slot.send()).rejects.toMatchObject({ code: 'timeout' })
      expect(calls).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a queued slot when the caller aborts and never reaches the hub', async () => {
    const caller = new AbortController()
    const { hub, calls } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({
      hub,
      ledger: new ActivationLedger(),
      broker: new HostBroker(),
    })
    let slotSignal: AbortSignal | undefined
    const run: WaitRun = async <T>(
      _node: string,
      signal: AbortSignal,
      _send: (binding: RequestBinding | undefined) => Promise<T>,
    ): Promise<T> => {
      slotSignal = signal
      const { promise, reject } = Promise.withResolvers<T>()
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
      return await promise
    }

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        signal: caller.signal,
        jobs: [{ target: 'node:alpha', node: 'alpha', id: '1' }],
        run,
      }),
    )
    await Promise.resolve()
    caller.abort()
    const result = await settling

    expect(result.outcome).toBe('cancelled')
    expect(slotSignal?.aborted).toBe(true)
    expect(calls).toEqual([])
  })

  it('returns ready for any when the subagent settles before the job and keeps the pending job target', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    let aborted = false
    const { hub } = fakeHub(async (node, ids, signal) =>
      stopAnswer(node, ids, signal, {
        jobs: ids.map((id) => ({ id, status: 'running' })),
        pending: [...ids],
      }).then((answer) => {
        aborted = true
        return answer
      }),
    )
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })

    const settling = port.settle(
      input({
        mode: 'any',
        timeoutMs: 5_000,
        jobs: [{ target: 'ws:proj', node: 'alpha', id: '1' }],
        subagents: ['child-1'],
      }),
    )
    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    const result = await settling

    expect(aborted).toBe(true)
    expect(result.outcome).toBe('ready')
    expect(result.jobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1', status: 'running' }])
    expect(result.subagents).toEqual([
      { id: 'child-1', status: 'completed', stopReason: 'completed' },
    ])
    expect(result.pendingJobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1' }])
    expect(result.pendingSubagents).toEqual([])
  })
})

describe('wait port: local subagent slots', () => {
  it('marks one local slot and releases it after the subagent settles', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    const { hub, calls } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
    let marks = 0
    let slotSignal: AbortSignal | undefined
    let finished = false
    const runLocal: WaitRunLocal = async <T>(
      signal: AbortSignal,
      send: (markDispatched?: () => void) => Promise<T>,
    ): Promise<T> => {
      slotSignal = signal
      const result = await send(() => {
        marks += 1
      })
      finished = true
      return result
    }

    let settled = false
    const settling = port
      .settle(input({ mode: 'all', timeoutMs: 5_000, subagents: ['child-1'], runLocal }))
      .then((result) => {
        settled = true
        return result
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(marks).toBe(1)
    expect(slotSignal?.aborted).toBe(false)
    expect(settled).toBe(false)
    expect(finished).toBe(false)

    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    const result = await settling

    expect(result.outcome).toBe('ready')
    expect(result.subagents).toEqual([
      { id: 'child-1', status: 'completed', stopReason: 'completed' },
    ])
    expect(finished).toBe(true)
    expect(slotSignal?.aborted).toBe(false)
    expect(calls).toEqual([])
  })

  it('aborts a queued local slot at the deadline without delivery grace', async () => {
    vi.useFakeTimers()
    try {
      const ledger = new ActivationLedger()
      ledger.begin('child-1', 'parent')
      const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
      const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
      let slotSignal: AbortSignal | undefined
      const runLocal: WaitRunLocal = async <T>(
        signal: AbortSignal,
        _send: (markDispatched?: () => void) => Promise<T>,
      ): Promise<T> => {
        slotSignal = signal
        const { promise, reject } = Promise.withResolvers<T>()
        signal.addEventListener('abort', () => reject(new Error('queued slot aborted')), {
          once: true,
        })
        return await promise
      }

      const settling = port.settle(
        input({ mode: 'all', timeoutMs: 25, subagents: ['child-1'], runLocal }),
      )
      let settled = false
      void settling.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(25)
      const result = await settling

      expect(settled).toBe(true)
      expect(slotSignal?.aborted).toBe(true)
      expect(result.outcome).toBe('timeout')
      expect(result.subagents).toEqual([{ id: 'child-1', status: 'running' }])
      expect(result.pendingSubagents).toEqual(['child-1'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('acquires its local slot before returning ready for an already terminal subagent', async () => {
    vi.useFakeTimers()
    try {
      const ledger = new ActivationLedger()
      ledger.begin('child-1', 'parent')
      ledger.settle('child-1', { output: [], stopReason: 'completed' })
      const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
      const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
      const admit = Promise.withResolvers<void>()
      let marks = 0
      const runLocal: WaitRunLocal = async <T>(
        _signal: AbortSignal,
        send: (markDispatched?: () => void) => Promise<T>,
      ): Promise<T> => {
        await admit.promise
        return await send(() => {
          marks += 1
        })
      }

      let settled = false
      const settling = port
        .settle(input({ mode: 'all', timeoutMs: 5_000, subagents: ['child-1'], runLocal }))
        .then((result) => {
          settled = true
          return result
        })
      await vi.advanceTimersByTimeAsync(1)
      expect(marks).toBe(0)
      expect(settled).toBe(false)
      admit.resolve()
      await vi.advanceTimersByTimeAsync(1)
      const readyBeforeDeadline = settled
      if (!readyBeforeDeadline) await vi.advanceTimersByTimeAsync(5_000)
      const result = await settling

      expect(marks).toBe(1)
      expect(readyBeforeDeadline).toBe(true)
      expect(result.outcome).toBe('ready')
      expect(result.subagents).toEqual([
        { id: 'child-1', status: 'completed', stopReason: 'completed' },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports local budget refusal instead of ready for an already terminal subagent', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
    const runLocal: WaitRunLocal = async () => {
      throw new CoreError('overloaded', 'program call budget exceeded', {
        reason: 'calls',
        dispatched: false,
      })
    }

    await expect(
      port.settle(input({ mode: 'all', timeoutMs: 5_000, subagents: ['child-1'], runLocal })),
    ).rejects.toMatchObject({ code: 'overloaded' })
  })

  it('times out and aborts a queued local slot even when the subagent is already terminal', async () => {
    vi.useFakeTimers()
    try {
      const ledger = new ActivationLedger()
      ledger.begin('child-1', 'parent')
      ledger.settle('child-1', { output: [], stopReason: 'completed' })
      const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
      const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
      let slotSignal: AbortSignal | undefined
      const runLocal: WaitRunLocal = async <T>(
        signal: AbortSignal,
        _send: (markDispatched?: () => void) => Promise<T>,
      ): Promise<T> => {
        slotSignal = signal
        const { promise, reject } = Promise.withResolvers<T>()
        signal.addEventListener('abort', () => reject(new Error('queued slot aborted')), {
          once: true,
        })
        return await promise
      }

      const settling = port.settle(
        input({ mode: 'all', timeoutMs: 25, subagents: ['child-1'], runLocal }),
      )
      await vi.advanceTimersByTimeAsync(25)
      const result = await settling

      expect(slotSignal?.aborted).toBe(true)
      expect(result.outcome).toBe('timeout')
      expect(result.subagents).toEqual([
        { id: 'child-1', status: 'completed', stopReason: 'completed' },
      ])
      expect(result.pendingSubagents).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a queued local slot even when the subagent is already terminal', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    ledger.settle('child-1', { output: [], stopReason: 'completed' })
    const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
    const caller = new AbortController()
    let slotSignal: AbortSignal | undefined
    const runLocal: WaitRunLocal = async <T>(
      signal: AbortSignal,
      _send: (markDispatched?: () => void) => Promise<T>,
    ): Promise<T> => {
      slotSignal = signal
      const { promise, reject } = Promise.withResolvers<T>()
      signal.addEventListener('abort', () => reject(new Error('queued slot aborted')), {
        once: true,
      })
      return await promise
    }

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        subagents: ['child-1'],
        signal: caller.signal,
        runLocal,
      }),
    )
    await Promise.resolve()
    caller.abort()
    const result = await settling

    expect(slotSignal?.aborted).toBe(true)
    expect(result.outcome).toBe('cancelled')
  })

  it('cancels a sent local slot when the caller aborts', async () => {
    const ledger = new ActivationLedger()
    ledger.begin('child-1', 'parent')
    const { hub } = fakeHub(async () => ({ jobs: [], pending: [] }))
    const port = createWaitPort({ hub, ledger, broker: new HostBroker() })
    const caller = new AbortController()
    let slotSignal: AbortSignal | undefined
    let slotError: unknown
    const runLocal: WaitRunLocal = async <T>(
      signal: AbortSignal,
      send: (markDispatched?: () => void) => Promise<T>,
    ): Promise<T> => {
      slotSignal = signal
      try {
        return await send(() => {})
      } catch (error) {
        slotError = error
        throw error
      }
    }

    const settling = port.settle(
      input({
        mode: 'all',
        timeoutMs: 5_000,
        subagents: ['child-1'],
        signal: caller.signal,
        runLocal,
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    caller.abort()
    const result = await settling

    expect(result.outcome).toBe('cancelled')
    expect(slotSignal?.aborted).toBe(true)
    expect(slotError).toMatchObject({ code: 'cancelled' })
  })
})
