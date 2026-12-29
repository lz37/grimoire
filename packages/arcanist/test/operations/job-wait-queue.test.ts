import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { jobList } from '#arcanist/operations/job'
import { settleWait, waitRequestOf } from '#arcanist/operations/wait'
import { ActivationLedger } from '#arcanist/runtime/activation'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { Dispatch } from '#arcanist/runtime/dispatch'

import { makeContext } from '../support/context.js'
import { unusedWait, waitSnapshot } from '../support/wait.js'

import type { RequestBinding } from 'sigil'

import type { AgentAccess } from '#arcanist/domain/access'
import type { BindingPort } from '#arcanist/ports/types'
import type { ProgramBudgetOptions } from '#arcanist/runtime/budget'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { JobSource, WaitSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { CallContext, ToolContext } from '#arcanist/tools/spec'

function budgetOf(overrides: Partial<ProgramBudgetOptions> = {}): ProgramBudget {
  return new ProgramBudget({
    maxCalls: 100,
    maxBytes: 1_000_000,
    perAgent: 2,
    perNode: 2,
    perService: 2,
    ...overrides,
  })
}

interface WorkspaceSeed {
  readonly node: string
  readonly nodeId: string
  readonly name: string
  readonly path: string
  readonly registration?: string
}

interface SetupOptions {
  readonly access: AgentAccess
  readonly identities?: ReadonlyArray<readonly [string, string]>
  readonly workspaces?: readonly WorkspaceSeed[]
  readonly budget?: ProgramBudget
}

/** One live runtime dispatch over the real access store and workspace mirror. */
async function setup(options: SetupOptions) {
  const store = new MemoryAgentAccessStore()
  await store.registerManaged('child', options.access)
  const catalog = new WorkspaceCatalog()
  for (const workspace of options.workspaces ?? []) {
    catalog.upsert(workspace.node, workspace.nodeId, {
      name: workspace.name,
      path: workspace.path,
      ...(workspace.registration === undefined ? {} : { registration: workspace.registration }),
    })
  }
  const nodeIds = new Map(options.identities ?? [])
  const controller = new AbortController()
  const registry: RuntimePorts['registry'] = {
    async list() {
      return []
    },
    async info() {
      return undefined
    },
    nodeId: (name) => nodeIds.get(name),
  }
  const budget = options.budget
  const call: CallContext = {
    agentId: 'child',
    signal: controller.signal,
    log: () => {},
    ...(budget === undefined ? {} : { program: { maxBytes: 4096, budget } }),
  }
  const ports: RuntimePorts = {
    access: store,
    rpc: {
      async request<Result = unknown>(): Promise<Result> {
        throw new Error('unused rpc')
      },
    },
    registry,
    global: {
      async list() {
        return []
      },
      async read() {
        return { body: '', updatedAt: 0 }
      },
      async write() {
        return { updatedAt: 0 }
      },
      async delete() {},
    },
    image: {
      async read(): Promise<never> {
        throw new Error('unused image')
      },
    },
    wait: unusedWait,
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const dispatch = new Dispatch(ports, catalog, call)
  const bindings: BindingPort = {
    nodesFor: (workspace) =>
      catalog
        .list()
        .filter((entry) => entry.name === workspace)
        .map((entry) => entry.node),
    locate: (workspace) => catalog.locate(workspace),
    root: (node, workspace) =>
      catalog.list(node).find((entry) => entry.name === workspace)?.path ?? '',
    list: async () => [],
    bind: async (node, path) => ({
      node,
      name: 'repo',
      path,
      status: 'stopped',
      lifecycle: 'open',
      holderCount: 1,
    }),
    unbind: async (node, name) => ({
      node,
      name,
      path: '',
      status: 'stopped',
      lifecycle: 'closing',
      holderCount: 0,
    }),
  }
  const context = (overrides: Partial<ToolContext> = {}): OperationContext => ({
    ...makeContext({
      agentId: 'child',
      signal: controller.signal,
      access: store.get('child'),
      nodeId: (alias) => nodeIds.get(alias),
      bindings,
      dispatch,
      ...(budget === undefined ? {} : { program: { maxBytes: 4096, budget } }),
      ...overrides,
    }),
    target: undefined,
  })
  return { store, catalog, nodeIds, controller, budget, dispatch, context }
}

function jobView() {
  return {
    jobs: [],
    total: 0,
    page: { text: '', first_line: 1, last_line: 1, total_lines: 1, truncated: false },
  }
}

describe('job_ls destination slots', () => {
  it('rechecks live permission after a queued budget wait before asking the node', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: { permissions: { allow: [{ kind: 'node', node: 'alpha' }] } },
      identities: [['alpha', 'alpha-id']],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const view = vi.fn<JobSource['view']>(async () => jobView())
    const ctx = harness.context({ job: { list: vi.fn(), view, get: vi.fn(), kill: vi.fn() } })

    const pending = jobList({ targets: ['node:alpha'] }, ctx)
    await Promise.resolve()
    expect(budget.snapshot().queued).toBe(1)

    await harness.store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'beta' }] },
    })
    held.complete(0)

    await expect(pending).rejects.toMatchObject({ code: 'target_denied' })
    expect(view).not.toHaveBeenCalled()
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0 })
  })

  it('fails a queued node target closed when its alias is rebound', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: { permissions: { allow: [{ kind: 'node', node: 'alpha' }] } },
      identities: [['alpha', 'alpha-id']],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const view = vi.fn<JobSource['view']>(async () => jobView())
    const ctx = harness.context({ job: { list: vi.fn(), view, get: vi.fn(), kill: vi.fn() } })

    const pending = jobList({ targets: ['node:alpha'] }, ctx)
    await Promise.resolve()
    harness.nodeIds.set('alpha', 'alpha-replacement')
    held.complete(0)

    await expect(pending).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(view).not.toHaveBeenCalled()
  })

  it('fails a queued workspace target closed when its registration changes', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: { permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] } },
      identities: [['alpha', 'alpha-id']],
      workspaces: [
        {
          node: 'alpha',
          nodeId: 'alpha-id',
          name: 'repo',
          path: '/roots/alpha/repo',
          registration: 'reg-1',
        },
      ],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const view = vi.fn<JobSource['view']>(async () => jobView())
    const ctx = harness.context({ job: { list: vi.fn(), view, get: vi.fn(), kill: vi.fn() } })

    const pending = jobList({ targets: ['ws:repo'] }, ctx)
    await Promise.resolve()
    harness.catalog.upsert('alpha', 'alpha-id', {
      name: 'repo',
      path: '/roots/alpha/repo',
      registration: 'reg-2',
    })
    held.complete(0)

    await expect(pending).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(view).not.toHaveBeenCalled()
  })

  it('accounts a multi-node listing per destination and passes captured node bindings', async () => {
    const budget = budgetOf({ perAgent: 2, perNode: 1, perService: 2 })
    const harness = await setup({
      access: {
        permissions: {
          allow: [
            { kind: 'node', node: 'alpha' },
            { kind: 'node', node: 'beta' },
          ],
        },
      },
      identities: [
        ['alpha', 'alpha-id'],
        ['beta', 'beta-id'],
      ],
      budget,
    })
    const both = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seen: Array<{ readonly node: string; readonly binding?: RequestBinding }> = []
    const list = vi.fn<JobSource['list']>(async (scope, binding) => {
      seen.push({ node: scope.node, ...(binding === undefined ? {} : { binding }) })
      if (seen.length === 2) both.resolve()
      await release.promise
      return []
    })
    const ctx = harness.context({ job: { list, view: vi.fn(), get: vi.fn(), kill: vi.fn() } })

    const pending = jobList({ targets: ['node:alpha', 'node:beta'] }, ctx)
    await both.promise

    const running = budget.snapshot()
    expect(running.agents['child']).toMatchObject({ running: 2, peak: 2 })
    expect(running.nodes['alpha']).toMatchObject({ running: 1, peak: 1, calls: 1 })
    expect(running.nodes['beta']).toMatchObject({ running: 1, peak: 1, calls: 1 })
    expect(Object.values(running.services)).toHaveLength(2)
    expect(Object.values(running.services).every((row) => row.running === 1)).toBe(true)

    release.resolve()
    const produced = await pending
    expect(seen.toSorted((left, right) => left.node.localeCompare(right.node))).toEqual([
      { node: 'alpha', binding: { node_id: 'alpha-id' } },
      { node: 'beta', binding: { node_id: 'beta-id' } },
    ])
    expect(produced.value).toMatchObject({ jobs: [], total: 0, failures: [] })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 2 })
  })
})

describe('wait destination slots', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('captures the implicit default target before queueing and denies after revocation', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: {
        permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
        defaultTarget: { kind: 'node', node: 'alpha' },
      },
      identities: [['alpha', 'alpha-id']],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const requestNode = vi.fn(unusedWait.requestNode)
    const ctx = harness.context({ wait: { ...unusedWait, requestNode } })

    const pending = settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)
    const denied = expect(pending).rejects.toMatchObject({ code: 'target_denied' })
    expect(budget.snapshot().queued).toBe(1)

    await harness.store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'beta' }] },
      defaultTarget: { kind: 'node', node: 'alpha' },
    })
    held.complete(0)

    await denied
    expect(requestNode).not.toHaveBeenCalled()
  })

  it.each(['primary', 'other'] as const)(
    'refuses all IDs if the %s binding on the node changes while queued',
    async (changed) => {
      const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
      const workspaces: WorkspaceSeed[] = [
        {
          node: 'alpha',
          nodeId: 'alpha-id',
          name: 'primary',
          path: '/roots/primary',
          registration: 'reg-1',
        },
        {
          node: 'alpha',
          nodeId: 'alpha-id',
          name: 'other',
          path: '/roots/other',
          registration: 'reg-2',
        },
      ]
      const harness = await setup({
        access: {
          permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
          defaultTarget: { kind: 'workspace', workspace: 'primary' },
        },
        identities: [['alpha', 'alpha-id']],
        workspaces,
        budget,
      })
      const held = await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
      const requestNode = vi.fn(unusedWait.requestNode)
      const ctx = harness.context({ wait: { ...unusedWait, requestNode } })

      const pending = settleWait(
        waitRequestOf({ jobs: [{ id: 'j1' }, { target: 'ws:other', id: 'j2' }] }),
        ctx,
      )
      const denied = expect(pending).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(budget.snapshot().queued).toBe(1)
      harness.catalog.upsert('alpha', 'alpha-id', {
        name: changed,
        path: `/roots/${changed}`,
        registration: 'replacement',
      })
      held.complete(0)

      await denied
      expect(requestNode).not.toHaveBeenCalled()
    },
  )

  it('sends a mixed wait after admission with only its remaining budget and captured workspace binding', async () => {
    const budget = budgetOf({ perAgent: 1 })
    const harness = await setup({
      access: {
        permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
        defaultTarget: { kind: 'workspace', workspace: 'repo' },
      },
      identities: [['alpha', 'alpha-id']],
      workspaces: [
        {
          node: 'alpha',
          nodeId: 'alpha-id',
          name: 'repo',
          path: '/roots/repo',
          registration: 'reg-1',
        },
      ],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
    const ledger = new ActivationLedger()
    ledger.begin('a1', 'child')
    const requestNode = vi.fn<WaitSource['requestNode']>(async () =>
      waitSnapshot([['j1', 'running']], true),
    )
    const ctx = harness.context({ wait: { ...unusedWait, requestNode, ledger } })
    let answered = false
    const pending = settleWait(
      waitRequestOf({ jobs: [{ id: 'j1' }], subagents: ['a1'], timeout_ms: 200 }),
      ctx,
    ).then((answer) => {
      answered = true
      return answer
    })

    await vi.advanceTimersByTimeAsync(150)
    expect(requestNode).not.toHaveBeenCalled()
    held.complete(0)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(49)
    expect(answered).toBe(false)
    expect(requestNode).toHaveBeenCalledTimes(1)
    expect(requestNode).toHaveBeenCalledWith(
      'alpha',
      { ids: ['j1'], mode: 'all', timeout_ms: 50 },
      expect.objectContaining({
        agent: 'child',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-1' },
      }),
    )
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).value).toMatchObject({
      outcome: 'timeout',
      pendingJobs: [{ target: 'ws:repo', id: 'j1' }],
      pendingSubagents: ['a1'],
    })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0 })
  })

  it('cancels a queued node slot without sending when the caller aborts', async () => {
    const budget = budgetOf({ perAgent: 1 })
    const harness = await setup({
      access: { permissions: {} },
      identities: [['alpha', 'alpha-id']],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
    const requestNode = vi.fn(unusedWait.requestNode)
    const pending = settleWait(
      waitRequestOf({ jobs: [{ target: 'node:alpha', id: 'j1' }] }),
      harness.context({ wait: { ...unusedWait, requestNode } }),
    )
    expect(budget.snapshot().queued).toBe(1)
    harness.controller.abort()
    expect((await pending).value).toMatchObject({ outcome: 'cancelled' })
    held.complete(0)
    expect(requestNode).not.toHaveBeenCalled()
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, cancelledQueued: 1 })
  })

  it('holds one slot per destination and forwards its captured binding', async () => {
    const budget = budgetOf({ perAgent: 2, perNode: 1, perService: 2 })
    const harness = await setup({
      access: { permissions: {} },
      identities: [
        ['alpha', 'alpha-id'],
        ['beta', 'beta-id'],
      ],
      budget,
    })
    const both = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seen: Array<{ readonly node: string; readonly binding?: RequestBinding }> = []
    const requestNode: WaitSource['requestNode'] = async (node, { ids }, { binding }) => {
      seen.push({ node, ...(binding === undefined ? {} : { binding }) })
      if (seen.length === 2) both.resolve()
      await release.promise
      return waitSnapshot(ids.map((id) => [id, 'completed'] as const))
    }
    const ctx = harness.context({ wait: { ...unusedWait, requestNode } })
    const pending = settleWait(
      waitRequestOf({
        jobs: [
          { target: 'node:alpha', id: 'j1' },
          { target: 'node:beta', id: 'j2' },
        ],
      }),
      ctx,
    )
    await both.promise
    expect(budget.snapshot().agents['child']).toMatchObject({ running: 2, peak: 2 })
    expect(seen).toEqual([
      { node: 'alpha', binding: { node_id: 'alpha-id' } },
      { node: 'beta', binding: { node_id: 'beta-id' } },
    ])
    release.resolve()
    expect((await pending).value).toMatchObject({ outcome: 'ready' })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 2 })
  })
})

describe('local subagent wait slots', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('accounts one host-local slot while the child runs and releases it on settlement', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({ access: { permissions: { allow: [] } }, budget })
    const ledger = new ActivationLedger()
    const child = ledger.begin('a1', 'child')
    const ctx = harness.context({ wait: { ...unusedWait, ledger } })
    const pending = settleWait(waitRequestOf({ subagents: ['a1'] }), ctx)

    await vi.advanceTimersByTimeAsync(0)
    const running = budget.snapshot()
    expect(running.agents['child']).toMatchObject({ running: 1, calls: 1, dispatched: 1 })
    expect(running.nodes).toEqual({})
    ledger.settle(child, { stopReason: 'completed' })

    expect((await pending).value).toMatchObject({ outcome: 'ready', pendingSubagents: [] })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 1 })
  })

  it.each(['running', 'completed'] as const)(
    'uses one deadline while queued with a %s child',
    async (status) => {
      const budget = budgetOf({ perAgent: 1 })
      const harness = await setup({ access: { permissions: { allow: [] } }, budget })
      const held = await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
      const ledger = new ActivationLedger()
      const child = ledger.begin('a1', 'child')
      if (status === 'completed') ledger.settle(child, { stopReason: 'completed' })
      const ctx = harness.context({ wait: { ...unusedWait, ledger } })
      const pending = settleWait(waitRequestOf({ subagents: ['a1'], timeout_ms: 25 }), ctx)
      expect(budget.snapshot().queued).toBe(1)
      await vi.advanceTimersByTimeAsync(25)

      expect((await pending).value).toMatchObject({
        outcome: 'timeout',
        subagents: [{ id: 'a1', status }],
        pendingSubagents: status === 'running' ? ['a1'] : [],
      })
      expect(budget.snapshot()).toMatchObject({ running: 1, queued: 0, cancelledQueued: 1 })
      held.complete(0)
    },
  )

  it('waits for local admission even if the child has already finished', async () => {
    const budget = budgetOf({ perAgent: 1 })
    const harness = await setup({ access: { permissions: { allow: [] } }, budget })
    const held = await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
    const ledger = new ActivationLedger()
    const child = ledger.begin('a1', 'child')
    ledger.settle(child, { stopReason: 'completed' })
    const ctx = harness.context({ wait: { ...unusedWait, ledger } })
    let answered = false
    const pending = settleWait(waitRequestOf({ subagents: ['a1'] }), ctx).then((answer) => {
      answered = true
      return answer
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(answered).toBe(false)
    held.complete(0)

    expect((await pending).value).toMatchObject({ outcome: 'ready', pendingSubagents: [] })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 2 })
  })

  it('does not bypass a local admission refusal for an already terminal child', async () => {
    const budget = budgetOf({ maxCalls: 0 })
    const harness = await setup({ access: { permissions: { allow: [] } }, budget })
    const ledger = new ActivationLedger()
    const child = ledger.begin('a1', 'child')
    ledger.settle(child, { stopReason: 'completed' })
    const ctx = harness.context({ wait: { ...unusedWait, ledger } })
    await expect(settleWait(waitRequestOf({ subagents: ['a1'] }), ctx)).rejects.toMatchObject({
      code: 'overloaded',
    })
  })

  it.each(['queued', 'running'] as const)(
    'cancels a %s local wait without consuming the next admission',
    async (state) => {
      const budget = budgetOf({ perAgent: 1, maxCalls: 2 })
      const harness = await setup({ access: { permissions: { allow: [] } }, budget })
      const held =
        state === 'queued'
          ? await budget.acquire({ agent: 'child', node: 'hold', service: 'hold' })
          : undefined
      const ledger = new ActivationLedger()
      const child = ledger.begin('a1', 'child')
      if (state === 'queued') ledger.settle(child, { stopReason: 'completed' })
      const ctx = harness.context({ wait: { ...unusedWait, ledger } })
      const pending = settleWait(waitRequestOf({ subagents: ['a1'] }), ctx)
      await vi.advanceTimersByTimeAsync(0)
      expect(budget.snapshot()).toMatchObject({ running: 1, queued: state === 'queued' ? 1 : 0 })
      harness.controller.abort()
      held?.complete(0)

      expect((await pending).value).toMatchObject({ outcome: 'cancelled' })
      const next = await budget.acquire({ agent: 'child', service: 'next' })
      next.complete(0)
      expect(budget.snapshot()).toMatchObject({
        running: 0,
        queued: 0,
        cancelledQueued: state === 'queued' ? 1 : 0,
        cancelledDispatched: state === 'running' ? 1 : 0,
      })
    },
  )
})
