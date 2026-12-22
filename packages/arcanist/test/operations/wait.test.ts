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
  it('resolves a workspace target to its node, keeps the first spelling, and dedupes by node and id', async () => {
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
      { target: 'ws:proj', node: 'dev', id: 'j1' },
      { target: 'node:dev', node: 'dev', id: 'j2' },
    ])
    expect(input?.subagents).toEqual(['a1'])
    expect(input?.mode).toBe('all')
    expect(input?.timeoutMs).toBe(1000)
    expect(input?.signal).toBe(ctx.signal)
  })

  it('keeps the same id on two different nodes as two references', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({ wait: { settle } })

    await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'node:alpha', id: 'j1' },
          { target: 'node:beta', id: 'j1' },
        ],
      }),
      ctx,
    )

    expect(settle.mock.calls[0]?.[0].jobs).toEqual([
      { target: 'node:alpha', node: 'alpha', id: 'j1' },
      { target: 'node:beta', node: 'beta', id: 'j1' },
    ])
  })

  it('falls back to the caller default target for a job that names none', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      access: { permissions: { deny: [] }, defaultTarget: { kind: 'node', node: 'dev' } },
    })

    await settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)

    expect(settle.mock.calls[0]?.[0].jobs).toEqual([{ target: 'node:dev', node: 'dev', id: 'j1' }])
  })

  it('authorizes a default workspace target and keeps its spelling when a later alias dedupes', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      bindings,
      access: {
        permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] },
        defaultTarget: { kind: 'workspace', workspace: 'proj' },
      },
    })

    await settleWait(waitRequestOf({ jobs: [{ id: 'j1' }, { target: 'ws:proj', id: 'j1' }] }), ctx)

    expect(settle.mock.calls[0]?.[0].jobs).toEqual([{ target: 'ws:proj', node: 'dev', id: 'j1' }])
  })

  it('authorizes a reference that uses the default target before waiting', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      access: {
        permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] },
        defaultTarget: { kind: 'node', node: 'prod' },
      },
    })

    await expect(settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)).rejects.toMatchObject({
      code: 'target_denied',
    })
    expect(settle).not.toHaveBeenCalled()
  })

  it('authorizes every reference before a duplicate is dropped', async () => {
    const settle = vi.fn<WaitSource['settle']>(async () => result())
    const ctx = makeContext({
      wait: { settle },
      bindings,
      access: { permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] } },
    })

    await expect(
      settleWait(
        waitRequestOf({
          jobs: [
            { target: 'ws:proj', id: 'j1' },
            { target: 'node:dev', id: 'j1' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(settle).not.toHaveBeenCalled()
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

  it('omits both workspace and node hints when a mixed wait outlives the original node', async () => {
    let identity = 'first'
    const settle: WaitSource['settle'] = async ({ jobs }) => {
      identity = 'replacement'
      return result({
        outcome: 'message',
        jobs: jobs.map((job, index) => ({ ...job, status: index === 0 ? 'completed' : 'unknown' })),
        pendingJobs: jobs.slice(1),
        pendingSubagents: ['slow'],
      })
    }
    const ctx = makeContext({ wait: { settle }, bindings, nodeId: () => identity })
    const produced = await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'ws:proj', id: 'j1' },
          { target: 'node:dev', id: 'j2' },
        ],
        subagents: ['slow'],
      }),
      ctx,
    )
    expect(produced.text).toContain('completed')
    expect(produced.text).toContain('j2')
    expect(produced.text).not.toMatch(/ws:proj|node:dev/u)
    expect(JSON.stringify(produced.value)).not.toContain('"target"')
  })

  it('keeps the workspace spelling at settlement when it still uniquely names the original node', async () => {
    const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
    const settle = vi.fn<WaitSource['settle']>(async () => {
      movable.move({ kind: 'unique', node: 'dev', path: '/moved/dev/proj' })
      return result({
        jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
      })
    })
    const ctx = makeContext({ wait: { settle }, bindings: movable.bindings })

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

  it('falls back to the original authorized node when a workspace closes or rebinds', async () => {
    for (const moved of [
      { kind: 'unknown' as const },
      { kind: 'unique' as const, node: 'beta', path: '/real/beta/proj' },
    ]) {
      const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
      const settle = vi.fn<WaitSource['settle']>(async () => {
        movable.move(moved)
        return result({
          jobs: [
            { target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' },
            { target: 'ws:proj', node: 'dev', id: 'j2', status: 'running' },
          ],
          pendingJobs: [{ target: 'ws:proj', node: 'dev', id: 'j2' }],
        })
      })
      const ctx = makeContext({
        wait: { settle },
        bindings: movable.bindings,
        access: {
          permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] },
          defaultTarget: { kind: 'node', node: 'dev' },
        },
      })

      const produced = await settleWait(
        waitRequestOf({
          jobs: [
            { target: 'ws:proj', id: 'j1' },
            { target: 'ws:proj', id: 'j2' },
          ],
        }),
        ctx,
      )

      expect(produced.value).toEqual({
        outcome: 'ready',
        jobs: [
          { target: 'node:dev', node: 'dev', id: 'j1', status: 'completed' },
          { target: 'node:dev', node: 'dev', id: 'j2', status: 'running' },
        ],
        subagents: [],
        pendingJobs: [{ target: 'node:dev', node: 'dev', id: 'j2' }],
        pendingSubagents: [],
      })
      expect(produced.text).toContain('job {"target":"node:dev","id":"j1"} (completed)')
      expect(produced.text).toContain('pending jobs: {"target":"node:dev","id":"j2"}')
    }
  })

  it('omits a stale workspace target for a workspace-only child and explains rediscovery', async () => {
    const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
    const settle = vi.fn<WaitSource['settle']>(async () => {
      movable.move({ kind: 'unique', node: 'beta', path: '/real/beta/proj' })
      return result({
        jobs: [
          { target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' },
          { target: 'ws:proj', node: 'dev', id: 'j2', status: 'running' },
        ],
        pendingJobs: [{ target: 'ws:proj', node: 'dev', id: 'j2' }],
      })
    })
    const ctx = makeContext({
      wait: { settle },
      bindings: movable.bindings,
      access: {
        permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] },
        defaultTarget: { kind: 'workspace', workspace: 'proj' },
      },
    })

    const produced = await settleWait(
      waitRequestOf({
        jobs: [
          { target: 'ws:proj', id: 'j1' },
          { target: 'ws:proj', id: 'j2' },
        ],
      }),
      ctx,
    )

    expect(produced.value).toEqual({
      outcome: 'ready',
      jobs: [
        { node: 'dev', id: 'j1', status: 'completed' },
        { node: 'dev', id: 'j2', status: 'running' },
      ],
      subagents: [],
      pendingJobs: [{ node: 'dev', id: 'j2' }],
      pendingSubagents: [],
      rediscover: 'target unavailable; rediscover with ws_ls then job_ls',
    })
    expect(produced.text).toContain(
      'job j1 (completed); target unavailable; rediscover with ws_ls then job_ls',
    )
    expect(produced.text).toContain(
      'pending jobs: j2 (target unavailable; rediscover with ws_ls then job_ls)',
    )
    expect(produced.text).not.toContain('"target":"ws:proj"')
    expect(produced.text).not.toContain('"target":"node:')
  })

  it('keeps cancellation and message outcomes and status when a stale target is omitted', async () => {
    for (const outcome of ['cancelled', 'message'] as const) {
      const movable = movableBindings({ kind: 'unique', node: 'dev', path: '/real/dev/proj' })
      const settle = vi.fn<WaitSource['settle']>(async () => {
        movable.move({ kind: 'unknown' })
        return result({
          outcome,
          jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'running' }],
          pendingJobs: [{ target: 'ws:proj', node: 'dev', id: 'j1' }],
        })
      })
      const ctx = makeContext({
        wait: { settle },
        bindings: movable.bindings,
        access: {
          permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] },
          defaultTarget: { kind: 'workspace', workspace: 'proj' },
        },
      })

      const produced = await settleWait(
        waitRequestOf({ jobs: [{ target: 'ws:proj', id: 'j1' }] }),
        ctx,
      )

      expect(produced.value).toEqual({
        outcome,
        jobs: [{ node: 'dev', id: 'j1', status: 'running' }],
        subagents: [],
        pendingJobs: [{ node: 'dev', id: 'j1' }],
        pendingSubagents: [],
        rediscover: 'target unavailable; rediscover with ws_ls then job_ls',
      })
      expect(produced.text).toContain(`[${outcome}]`)
      expect(produced.text).toContain(
        'job j1 (running); target unavailable; rediscover with ws_ls then job_ls',
      )
    }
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
      result({ jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }] }),
    )
    const ctx = makeContext({ wait: { settle }, bindings })

    const outcome = await tool.execute(
      { jobs: [{ target: 'ws:proj', id: 'j1' }], mode: 'any', timeout: 1000 },
      ctx,
    )

    expect(outcome.value).toMatchObject({
      outcome: 'ready',
      jobs: [{ target: 'ws:proj', node: 'dev', id: 'j1', status: 'completed' }],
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
      result({ jobs: [{ target: 'node:dev', node: 'dev', id: 'j1', status: 'completed' }] }),
    )
    const ctx = makeContext({ wait: { settle } })

    const produced = await tool.execute({ jobs: [{ target: 'node:dev', id: 'j1' }] }, ctx)

    expect(settle.mock.calls).toHaveLength(1)
    expect(produced.text).toContain('job {"target":"node:dev","id":"j1"} (completed)')
  })
})
