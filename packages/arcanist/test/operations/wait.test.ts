import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { OPERATIONS } from '#arcanist/operations/index'
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  settleWait,
  waitRequestOf,
} from '#arcanist/operations/wait'
import { ActivationLedger } from '#arcanist/runtime/activation'
import { renderWait, waitProduced } from '#arcanist/sources/wait'
import { createContractTools } from '#arcanist/tools/registry'

import { makeContext } from '../support/context.js'
import { unusedWait, waitSnapshot } from '../support/wait.js'

import type { WorkspaceLocation } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { WaitResult, WaitSource } from '#arcanist/sources/types'
import type { ContractStages } from '#arcanist/tools/pipeline'

const bindings: BindingPort = {
  nodesFor: (workspace) => (workspace === 'proj' ? ['dev'] : []),
  locate: (workspace) =>
    workspace === 'proj'
      ? { kind: 'unique', node: 'dev', path: '/real/dev/proj' }
      : { kind: 'unknown' },
  root: (node, workspace) => `/real/${node}/${workspace}`,
  list: async () => [],
  bind: async (node, path) => ({
    node,
    name: 'proj',
    path,
    status: 'stopped',
    lifecycle: 'open',
    holderCount: 1,
  }),
  unbind: async () => {
    throw new Error('unused')
  },
}

function movableBindings(initial: WorkspaceLocation): {
  readonly bindings: BindingPort
  readonly move: (next: WorkspaceLocation) => void
} {
  let location = initial
  const moved: BindingPort = {
    ...bindings,
    nodesFor: (workspace) =>
      workspace === 'proj' && location.kind === 'unique' ? [location.node] : [],
    locate: () => location,
  }
  return {
    bindings: moved,
    move: (next) => {
      location = next
    },
  }
}

function result(overrides: Partial<WaitResult> = {}): WaitResult {
  return {
    jobs: [],
    subagents: [],
    pendingJobs: [],
    pendingSubagents: [],
    outcome: 'ready',
    ...overrides,
  }
}

function thrown(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error('expected a failure')
}

describe('wait validation', () => {
  it('refuses a wait with no reference at all', () => {
    expect(thrown(() => waitRequestOf({}))).toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'jobs' },
    })
    expect(thrown(() => waitRequestOf({ jobs: [], subagents: [] }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'jobs' },
    })
  })

  it('requires mode all or any', () => {
    expect(thrown(() => waitRequestOf({ subagents: ['a'], mode: 'some' }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'mode' },
    })
  })

  it('bounds the budget to 1..600000 and defaults it to 30 seconds', () => {
    expect(thrown(() => waitRequestOf({ subagents: ['a'], timeout_ms: 0 }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'timeout_ms' },
    })
    expect(
      thrown(() => waitRequestOf({ subagents: ['a'], timeout_ms: MAX_WAIT_TIMEOUT_MS + 1 })),
    ).toMatchObject({ code: 'bad_frame', data: { field: 'timeout_ms' } })

    expect(waitRequestOf({ subagents: ['a'] })).toMatchObject({
      mode: 'all',
      timeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
    })
    expect(
      waitRequestOf({ subagents: ['a'], mode: 'any', timeout_ms: MAX_WAIT_TIMEOUT_MS }),
    ).toMatchObject({ mode: 'any', timeoutMs: MAX_WAIT_TIMEOUT_MS })
  })

  it('refuses a job item without a string id or with a non-string target', () => {
    expect(thrown(() => waitRequestOf({ jobs: [{}] }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'jobs[0].id' },
    })
    expect(thrown(() => waitRequestOf({ jobs: [{ id: 'j', target: 3 }] }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'jobs[0].target' },
    })
  })
})

function completingNode() {
  return vi.fn<WaitSource['requestNode']>(async (_node, { ids }) =>
    waitSnapshot(ids.map((id) => [id, 'completed'] as const)),
  )
}

describe('wait target resolution', () => {
  it('resolves workspace aliases, dedupes node-and-id once and keeps the first authorized spelling', async () => {
    const requestNode = completingNode()
    const ledger = new ActivationLedger()
    const child = ledger.begin('a1', 'agent')
    ledger.settle(child, { stopReason: 'completed' })
    const ctx = makeContext({ wait: { ...unusedWait, requestNode, ledger }, bindings })

    const produced = await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'ws:proj', id: 'j1' },
          { target: 'node:dev', id: 'j1' },
          { target: 'node:dev', id: 'j2' },
          { target: 'node:beta', id: 'j1' },
        ],
        subagents: ['a1', 'a1'],
      }),
      ctx,
    )

    expect(requestNode.mock.calls.map(([node, { ids }]) => ({ node, ids }))).toEqual([
      { node: 'dev', ids: ['j1', 'j2'] },
      { node: 'beta', ids: ['j1'] },
    ])
    expect(produced.value).toMatchObject({
      outcome: 'ready',
      jobs: [
        { target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' },
        { target: 'node:dev', node: 'dev', id: 'j2', status: 'completed' },
        { target: 'node:beta', node: 'beta', id: 'j1', status: 'completed' },
      ],
      subagents: [{ id: 'a1', status: 'completed' }],
    })
  })

  it.each([
    { kind: 'node', node: 'dev', spelling: 'node:dev' },
    { kind: 'workspace', workspace: 'proj', spelling: 'ws:proj' },
  ] as const)('uses the authorized default $kind when a job names none', async (row) => {
    const { spelling, ...defaultTarget } = row
    const requestNode = completingNode()
    const ctx = makeContext({
      wait: { ...unusedWait, requestNode },
      bindings,
      access: { permissions: { allow: [defaultTarget] }, defaultTarget },
    })

    const produced = await settleWait(
      waitRequestOf({ jobs: [{ id: 'j1' }, { target: spelling, id: 'j1' }] }),
      ctx,
    )
    expect(produced.value).toMatchObject({ jobs: [{ target: spelling, node: 'dev', id: 'j1' }] })
    expect(requestNode.mock.calls.map(([node, { ids }]) => ({ node, ids }))).toEqual([
      { node: 'dev', ids: ['j1'] },
    ])
  })

  it.each([
    { jobs: [{ id: 'j1' }] },
    {
      jobs: [
        { target: 'ws:proj', id: 'j1' },
        { target: 'node:dev', id: 'j1' },
      ],
    },
    { jobs: [{ target: 'node:prod', id: 'unknown' }] },
  ])(
    'denies unauthorized explicit and default targets before touching the node (%j)',
    async ({ jobs }) => {
      const requestNode = completingNode()
      const ctx = makeContext({
        wait: { ...unusedWait, requestNode },
        bindings,
        access: {
          permissions: { allow: [{ kind: 'workspace', workspace: 'proj' }] },
          defaultTarget: { kind: 'node', node: 'prod' },
        },
      })

      await expect(settleWait(waitRequestOf({ jobs }), ctx)).rejects.toMatchObject({
        code: 'target_denied',
      })
      expect(requestNode).not.toHaveBeenCalled()
    },
  )

  it('omits both workspace and node hints when a mixed wait outlives the original node', async () => {
    let identity = 'first'
    const ledger = new ActivationLedger()
    ledger.begin('slow', 'agent')
    const requestNode: WaitSource['requestNode'] = async () => {
      identity = 'replacement'
      return waitSnapshot([
        ['j1', 'completed'],
        ['j2', 'running'],
      ])
    }
    const ctx = makeContext({
      wait: { ...unusedWait, requestNode, ledger },
      bindings,
      nodeId: () => identity,
    })
    const produced = await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'ws:proj', id: 'j1' },
          { target: 'node:dev', id: 'j2' },
        ],
        subagents: ['slow'],
        mode: 'any',
      }),
      ctx,
    )
    expect(produced.value).toMatchObject({
      outcome: 'ready',
      jobs: [
        { id: 'j1', status: 'completed' },
        { id: 'j2', status: 'running' },
      ],
      pendingJobs: [{ node: 'dev', id: 'j2' }],
      pendingSubagents: ['slow'],
    })
    expect(produced.text).not.toMatch(/ws:proj|node:dev/u)
    expect(JSON.stringify(produced.value)).not.toContain('"target"')
  })

  it('keeps a workspace still uniquely attached to the original node', async () => {
    const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
    const requestNode: WaitSource['requestNode'] = async () => {
      movable.move({ kind: 'unique', node: 'dev', path: '/moved/dev/proj' })
      return waitSnapshot([['j1', 'completed']])
    }
    const ctx = makeContext({ wait: { ...unusedWait, requestNode }, bindings: movable.bindings })

    const produced = await settleWait(
      waitRequestOf({ jobs: [{ target: 'ws:proj', id: 'j1' }] }),
      ctx,
    )
    expect(produced.value).toMatchObject({
      outcome: 'ready',
      jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
    })
    expect(produced.text).toContain('job {"target":"ws:proj","id":"j1"} (completed)')
  })

  it.each([
    { moved: { kind: 'unknown' }, nodeAllowed: true },
    { moved: { kind: 'unique', node: 'beta', path: '/real/beta/proj' }, nodeAllowed: true },
    { moved: { kind: 'unique', node: 'beta', path: '/real/beta/proj' }, nodeAllowed: false },
  ] as const)(
    'never returns a rebound workspace as a reusable job address (%j)',
    async ({ moved, nodeAllowed }) => {
      const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
      const requestNode: WaitSource['requestNode'] = async () => {
        movable.move(moved)
        return waitSnapshot([
          ['j1', 'completed'],
          ['j2', 'running'],
        ])
      }
      const ctx = makeContext({
        wait: { ...unusedWait, requestNode },
        bindings: movable.bindings,
        access: {
          permissions: {
            allow: nodeAllowed
              ? [{ kind: 'node', node: 'dev' }]
              : [{ kind: 'workspace', workspace: 'proj' }],
          },
        },
      })

      const produced = await settleWait(
        waitRequestOf({
          mode: 'any',
          jobs: [
            { target: 'ws:proj', id: 'j1' },
            { target: 'ws:proj', id: 'j2' },
          ],
        }),
        ctx,
      )
      const address = nodeAllowed ? { target: 'node:dev' } : {}
      expect(produced.value).toEqual({
        outcome: 'ready',
        jobs: [
          { ...address, node: 'dev', id: 'j1', status: 'completed' },
          { ...address, node: 'dev', id: 'j2', status: 'running' },
        ],
        subagents: [],
        pendingJobs: [{ ...address, node: 'dev', id: 'j2' }],
        pendingSubagents: [],
        ...(nodeAllowed
          ? {}
          : { rediscover: 'target unavailable; rediscover with ws_ls then job_ls' }),
      })
      expect(produced.text).not.toContain('"target":"ws:proj"')
      if (nodeAllowed) {
        expect(produced.text).toContain('pending jobs: {"target":"node:dev","id":"j2"}')
      } else {
        expect(produced.text).toContain(
          'job j1 (completed); target unavailable; rediscover with ws_ls then job_ls',
        )
        expect(produced.text).toContain(
          'pending jobs: j2 (target unavailable; rediscover with ws_ls then job_ls)',
        )
      }
    },
  )

  it.each(['cancelled', 'message'] as const)(
    'keeps %s and its pending row when a stale target is omitted',
    async (outcome) => {
      const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
      const caller = new AbortController()
      let announce: (() => void) | undefined
      const wait: WaitSource = {
        ...unusedWait,
        onMessage(_agent, listener) {
          announce = listener
          return () => {
            announce = undefined
          }
        },
        async requestNode() {
          movable.move({ kind: 'unknown' })
          if (outcome === 'cancelled') caller.abort()
          else announce?.()
          return waitSnapshot([['j1', 'running']])
        },
      }
      const ctx = makeContext({
        wait,
        signal: caller.signal,
        bindings: movable.bindings,
        access: { permissions: { allow: [{ kind: 'workspace', workspace: 'proj' }] } },
      })

      const produced = await settleWait(
        waitRequestOf({ jobs: [{ target: 'ws:proj', id: 'j1' }] }),
        ctx,
      )
      expect(produced.value).toEqual({
        outcome,
        jobs: [{ node: 'dev', id: 'j1', status: 'running' }],
        pendingJobs: [{ node: 'dev', id: 'j1' }],
        subagents: [],
        pendingSubagents: [],
        rediscover: 'target unavailable; rediscover with ws_ls then job_ls',
      })
      expect(produced.text).toContain(`[${outcome}]`)
      expect(produced.text).toContain(
        'job j1 (running); target unavailable; rediscover with ws_ls then job_ls',
      )
    },
  )

  it('refuses a target that is not a node or workspace', async () => {
    const requestNode = completingNode()
    const ctx = makeContext({ wait: { ...unusedWait, requestNode } })

    await expect(
      settleWait(waitRequestOf({ jobs: [{ target: 'global', id: 'j1' }] }), ctx),
    ).rejects.toMatchObject({ code: 'target_invalid' })
    expect(requestNode).not.toHaveBeenCalled()
  })
})

describe('wait rendering', () => {
  it('renders a ready answer as state only, with target spellings, never job output or subagent text', () => {
    const produced = waitProduced(
      result({
        jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
        subagents: [{ id: 'a1', status: 'completed', stopReason: 'end_turn' }],
      }),
    )

    expect(produced.text).toBe(
      '[ready] the requested wait condition is satisfied\njob {"target":"ws:proj","id":"j1"} (completed)\nsubagent a1 (completed, end_turn)',
    )
    expect(produced.value).toEqual({
      outcome: 'ready',
      jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
      subagents: [{ id: 'a1', status: 'completed', stopReason: 'end_turn' }],
      pendingJobs: [],
      pendingSubagents: [],
    })
  })

  it('renders a ready any answer with its running target rows and pending list', () => {
    const text = renderWait({
      jobs: [
        { target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' },
        { target: 'node:dev', node: 'dev', id: 'j2', status: 'running' },
      ],
      subagents: [],
      pendingJobs: [{ target: 'node:dev', node: 'dev', id: 'j2' }],
      pendingSubagents: [],
      outcome: 'ready',
    })

    expect(text).toContain('[ready] the requested wait condition is satisfied')
    expect(text).toContain('job {"target":"node:dev","id":"j2"} (running)')
    expect(text).toContain('pending jobs: {"target":"node:dev","id":"j2"}')
    expect(text).not.toContain('job dev/j2')
    expect(text).not.toContain('pending jobs: dev/j2')
  })

  it('renders pending target references on a timeout without claiming the work stopped', () => {
    const text = renderWait(
      result({
        outcome: 'timeout',
        jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'running' }],
        pendingJobs: [{ target: 'node:dev', node: 'dev', id: 'j2' }],
        pendingSubagents: ['a2'],
      }),
    )

    expect(text).toContain('[timeout] the wait budget expired; the work continues')
    expect(text).toContain('job {"target":"ws:proj","id":"j1"} (running)')
    expect(text).toContain('pending jobs: {"target":"node:dev","id":"j2"}')
    expect(text).toContain('pending subagents: a2')
  })

  it('renders a stale job without a reusable target and asks for rediscovery', () => {
    const produced = waitProduced({
      outcome: 'timeout',
      jobs: [{ node: 'dev', id: 'j1', status: 'running' }],
      subagents: [],
      pendingJobs: [{ node: 'dev', id: 'j1' }],
      pendingSubagents: [],
    })

    expect(produced.text).toContain(
      '[timeout] the wait budget expired; the work continues\njob j1 (running); target unavailable; rediscover with ws_ls then job_ls',
    )
    expect(produced.text).toContain(
      'pending jobs: j1 (target unavailable; rediscover with ws_ls then job_ls)',
    )
    expect(produced.value).toEqual({
      outcome: 'timeout',
      jobs: [{ node: 'dev', id: 'j1', status: 'running' }],
      subagents: [],
      pendingJobs: [{ node: 'dev', id: 'j1' }],
      pendingSubagents: [],
      rediscover: 'target unavailable; rediscover with ws_ls then job_ls',
    })
  })

  it('names the message interruption and the cancellation reason', () => {
    expect(renderWait(result({ outcome: 'message' }))).toContain(
      '[message] an incoming message interrupted the wait; the work continues',
    )
    expect(renderWait(result({ outcome: 'cancelled' }))).toContain(
      '[cancelled] the wait was cancelled; the work continues',
    )
  })
})

describe('wait tool surface', () => {
  it('declares the contract bounds and both modes', () => {
    const waitContract = CONTRACTS.find((contract) => contract.adapter === 'wait.settle')
    if (waitContract === undefined) throw new Error('missing wait contract')
    const timeout = waitContract.parameters.properties['timeout_ms']
    expect(timeout).toMatchObject({ type: 'integer', minimum: 1, maximum: MAX_WAIT_TIMEOUT_MS })
    expect(waitContract.parameters.properties['mode']).toMatchObject({
      type: 'string',
      enum: ['all', 'any'],
    })
  })

  it('runs the declared wait contract through validation and the same operation', async () => {
    const waitContract = CONTRACTS.find((contract) => contract.adapter === 'wait.settle')
    if (waitContract === undefined) throw new Error('missing wait contract')
    const stages: ContractStages = {
      resolveTarget: () => undefined,
      authorizeTarget: () => undefined,
    }
    const tool = createContractTools([waitContract], stages, {
      'wait.settle': OPERATIONS['wait.settle'],
    })[0]
    const requestNode = completingNode()
    const ctx = makeContext({ wait: { ...unusedWait, requestNode }, bindings })

    const outcome = await tool.execute(
      { jobs: [{ target: 'ws:proj', id: 'j1' }], mode: 'any', timeout_ms: 1000 },
      ctx,
    )

    expect(outcome.value).toMatchObject({
      outcome: 'ready',
      jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
    })
    expect(requestNode.mock.calls[0]?.[1]).toMatchObject({ mode: 'any', ids: ['j1'] })
  })

  it('fails an empty reference list and an over-cap budget at the contract boundary', async () => {
    const waitContract = CONTRACTS.find((contract) => contract.adapter === 'wait.settle')
    if (waitContract === undefined) throw new Error('missing wait contract')
    const stages: ContractStages = {
      resolveTarget: () => undefined,
      authorizeTarget: () => undefined,
    }
    const tool = createContractTools([waitContract], stages, {
      'wait.settle': OPERATIONS['wait.settle'],
    })[0]
    const requestNode = completingNode()
    const ctx = makeContext({ wait: { ...unusedWait, requestNode } })

    const empty = await tool.execute({ jobs: [], subagents: [] }, ctx)
    expect(empty.isError).toBe(true)
    expect(empty.value).toMatchObject({ code: 'bad_frame' })

    const overCap = await tool.execute(
      { jobs: [{ target: 'node:dev', id: 'j1' }], timeout_ms: MAX_WAIT_TIMEOUT_MS + 1 },
      ctx,
    )
    expect(overCap.isError).toBe(true)
    expect(overCap.value).toMatchObject({
      code: 'bad_frame',
      data: {
        reason: 'invalid_arguments',
        field: 'timeout_ms',
        problem: 'maximum',
        maximum: MAX_WAIT_TIMEOUT_MS,
      },
    })
    expect(requestNode).not.toHaveBeenCalled()
  })
})
