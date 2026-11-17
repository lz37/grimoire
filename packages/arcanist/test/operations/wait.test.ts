import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { OPERATIONS } from '#arcanist/operations/index'
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  settleWait,
  waitRequestOf,
} from '#arcanist/operations/wait'
import { renderWait, waitProduced } from '#arcanist/sources/wait'
import { createContractTools } from '#arcanist/tools/registry'

import { makeContext } from '../support/context.js'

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
    expect(thrown(() => waitRequestOf({ subagents: ['a'], timeout: 0 }))).toMatchObject({
      code: 'bad_frame',
      data: { field: 'timeout' },
    })
    expect(
      thrown(() => waitRequestOf({ subagents: ['a'], timeout: MAX_WAIT_TIMEOUT_MS + 1 })),
    ).toMatchObject({ code: 'bad_frame', data: { field: 'timeout' } })

    expect(waitRequestOf({ subagents: ['a'] })).toMatchObject({
      mode: 'all',
      timeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
    })
    expect(
      waitRequestOf({ subagents: ['a'], mode: 'any', timeout: MAX_WAIT_TIMEOUT_MS }),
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

describe('wait target resolution', () => {
  it('resolves a workspace target to its node and dedupes by node and id', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({ wait: { settle }, bindings })

    await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'ws:proj', id: 'j1' },
          { target: 'node:dev', id: 'j1' },
          { target: 'node:dev', id: 'j2' },
        ],
        subagents: ['a1', 'a1'],
        timeout: 1000,
      }),
      ctx,
    )

    const input = settle.mock.calls[0]?.[0]
    expect(input?.jobs).toEqual([
      { node: 'dev', id: 'j1' },
      { node: 'dev', id: 'j2' },
    ])
    expect(input?.subagents).toEqual(['a1'])
    expect(input?.mode).toBe('all')
    expect(input?.timeoutMs).toBe(1000)
    expect(input?.signal).toBe(ctx.signal)
  })

  it('falls back to the caller default target for a job that names none', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      access: { permissions: { deny: [] }, defaultTarget: { kind: 'node', node: 'dev' } },
    })

    await settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)

    expect(settle.mock.calls[0]?.[0].jobs).toEqual([{ node: 'dev', id: 'j1' }])
  })

  it('authorizes before the port can report existence', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
    })

    await expect(
      settleWait(waitRequestOf({ jobs: [{ target: 'node:prod', id: 'unknown' }] }), ctx),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(settle).not.toHaveBeenCalled()
  })

  it('refuses a target that is not a node or workspace', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({ wait: { settle } })

    await expect(
      settleWait(waitRequestOf({ jobs: [{ target: 'global', id: 'j1' }] }), ctx),
    ).rejects.toMatchObject({ code: 'target_invalid' })
    expect(settle).not.toHaveBeenCalled()
  })
})

describe('wait rendering', () => {
  it('renders a ready answer as state only, never job output or subagent text', () => {
    const produced = waitProduced(
      result({
        jobs: [{ node: 'dev', id: 'j1', status: 'completed' }],
        subagents: [{ id: 'a1', status: 'completed', stopReason: 'end_turn' }],
      }),
    )

    expect(produced.text).toBe(
      '[ready] the requested wait condition is satisfied\njob dev/j1 (completed)\nsubagent a1 (completed, end_turn)',
    )
    expect(produced.value).toEqual({
      outcome: 'ready',
      jobs: [{ node: 'dev', id: 'j1', status: 'completed' }],
      subagents: [{ id: 'a1', status: 'completed', stopReason: 'end_turn' }],
      pendingJobs: [],
      pendingSubagents: [],
    })
  })

  it('renders a ready any answer with its running rows and pending list', () => {
    const text = renderWait({
      jobs: [
        { node: 'dev', id: 'j1', status: 'completed' },
        { node: 'dev', id: 'j2', status: 'running' },
      ],
      subagents: [],
      pendingJobs: [{ node: 'dev', id: 'j2' }],
      pendingSubagents: [],
      outcome: 'ready',
    })

    expect(text).toContain('[ready] the requested wait condition is satisfied')
    expect(text).toContain('job dev/j2 (running)')
    expect(text).toContain('pending jobs: dev/j2')
  })

  it('renders pending references on a timeout without claiming the work stopped', () => {
    const text = renderWait(
      result({
        outcome: 'timeout',
        jobs: [{ node: 'dev', id: 'j1', status: 'running' }],
        pendingJobs: [{ node: 'dev', id: 'j2' }],
        pendingSubagents: ['a2'],
      }),
    )

    expect(text).toContain('[timeout] the wait budget expired; the work continues')
    expect(text).toContain('job dev/j1 (running)')
    expect(text).toContain('pending jobs: dev/j2')
    expect(text).toContain('pending subagents: a2')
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
    const timeout = waitContract.parameters.properties['timeout']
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
    const settle = vi.fn<WaitSource['settle']>(async () =>
      result({ jobs: [{ node: 'dev', id: 'j1', status: 'completed' }] }),
    )
    const ctx = makeContext({ wait: { settle } })

    const outcome = await tool.execute(
      { jobs: [{ target: 'node:dev', id: 'j1' }], mode: 'any', timeout: 1000 },
      ctx,
    )

    expect(outcome.value).toMatchObject({
      outcome: 'ready',
      jobs: [{ node: 'dev', id: 'j1', status: 'completed' }],
    })
    expect(settle.mock.calls[0]?.[0]).toMatchObject({ mode: 'any', timeoutMs: 1000 })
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
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({ wait: { settle } })

    const empty = await tool.execute({ jobs: [], subagents: [] }, ctx)
    expect(empty.isError).toBe(true)
    expect(empty.value).toMatchObject({ code: 'bad_frame' })

    const overCap = await tool.execute(
      { jobs: [{ target: 'node:dev', id: 'j1' }], timeout: MAX_WAIT_TIMEOUT_MS + 1 },
      ctx,
    )
    expect(overCap.isError).toBe(true)
    expect(overCap.value).toMatchObject({
      code: 'bad_frame',
      data: {
        reason: 'invalid_arguments',
        field: 'timeout',
        problem: 'maximum',
        maximum: MAX_WAIT_TIMEOUT_MS,
      },
    })
    expect(settle).not.toHaveBeenCalled()
  })

  it('executes through the same settle path as the flat operation', async () => {
    const waitContract = CONTRACTS.find((contract) => contract.adapter === 'wait.settle')
    if (waitContract === undefined) throw new Error('missing wait contract')
    const stages: ContractStages = {
      resolveTarget: () => undefined,
      authorizeTarget: () => undefined,
    }
    const tool = createContractTools([waitContract], stages, {
      'wait.settle': OPERATIONS['wait.settle'],
    })[0]
    const settle = vi.fn<WaitSource['settle']>(async () =>
      result({ jobs: [{ node: 'dev', id: 'j1', status: 'completed' }] }),
    )
    const ctx = makeContext({ wait: { settle } })

    const produced = await tool.execute({ jobs: [{ target: 'node:dev', id: 'j1' }] }, ctx)

    expect(settle.mock.calls).toHaveLength(1)
    expect(produced.text).toContain('job dev/j1 (completed)')
  })
})
