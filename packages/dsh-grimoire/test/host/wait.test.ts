import { describe, expect, it, vi } from 'vitest'

import { ActivationLedger } from '#dsh-grimoire/host/activation'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import type { WaitInput } from 'arcanist'
import type { SigilHub } from 'sigil'

/** One recorded `job.wait` call. */
interface Call {
  readonly node: string
  readonly ids: readonly string[]
  readonly mode: string
  readonly timeoutMs: number
  readonly signal: AbortSignal | undefined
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
        options?: { readonly signal?: AbortSignal; readonly deadlineMs?: number },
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
      const { hub } = fakeHub(async (node, ids, signal) =>
        stopAnswer(node, ids, signal, {
          jobs: ids.map((id) => ({ id, status: 'running' })),
          pending: [...ids],
          timed_out: true,
        }),
      )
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

      expect(result.outcome).toBe('timeout')
      expect(result.jobs).toEqual([
        { target: 'ws:proj', node: 'alpha', id: '1', status: 'running' },
      ])
      expect(result.pendingJobs).toEqual([{ target: 'ws:proj', node: 'alpha', id: '1' }])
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
