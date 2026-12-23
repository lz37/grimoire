import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { jobList } from '#arcanist/operations/job'
import { settleWait, waitRequestOf } from '#arcanist/operations/wait'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { Dispatch } from '#arcanist/runtime/dispatch'

import { makeContext } from '../support/context.js'

import type { RequestBinding } from 'sigil'

import type { AgentAccess } from '#arcanist/domain/access'
import type { BindingPort } from '#arcanist/ports/types'
import type { ProgramBudgetOptions } from '#arcanist/runtime/budget'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { JobSource, WaitResult, WaitSource } from '#arcanist/sources/types'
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

function emptyWait(): WaitResult {
  return { jobs: [], subagents: [], pendingJobs: [], pendingSubagents: [], outcome: 'ready' }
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
    wait: {
      async settle() {
        return emptyWait()
      },
    },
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
    const ctx = harness.context({ job: { list: vi.fn(), view, kill: vi.fn() } })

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
    const ctx = harness.context({ job: { list: vi.fn(), view, kill: vi.fn() } })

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
    const ctx = harness.context({ job: { list: vi.fn(), view, kill: vi.fn() } })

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
    const ctx = harness.context({ job: { list, view: vi.fn(), kill: vi.fn() } })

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
    const bindings: Array<RequestBinding | undefined> = []
    const wait: WaitSource = {
      async settle(input) {
        const job = input.jobs[0]
        const run = input.run
        if (job === undefined || run === undefined) throw new Error('wait slot was not wired')
        await run(job.node, input.signal, async (binding) => {
          bindings.push(binding)
          return true
        })
        return { ...emptyWait(), jobs: [{ ...job, status: 'completed' }] }
      },
    }
    const ctx = harness.context({ wait })

    const pending = settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)
    await Promise.resolve()
    expect(budget.snapshot().queued).toBe(1)

    await harness.store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'beta' }] },
      defaultTarget: { kind: 'node', node: 'alpha' },
    })
    held.complete(0)

    await expect(pending).rejects.toMatchObject({ code: 'target_denied' })
    expect(bindings).toEqual([])
  })

  it('fails a queued implicit workspace wait closed when its registration changes', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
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
          path: '/roots/alpha/repo',
          registration: 'reg-1',
        },
      ],
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const bindings: Array<RequestBinding | undefined> = []
    const wait: WaitSource = {
      async settle(input) {
        const job = input.jobs[0]
        const run = input.run
        if (job === undefined || run === undefined) throw new Error('wait slot was not wired')
        await run(job.node, input.signal, async (binding) => {
          bindings.push(binding)
          return true
        })
        return { ...emptyWait(), jobs: [{ ...job, status: 'completed' }] }
      },
    }
    const ctx = harness.context({ wait })

    const pending = settleWait(waitRequestOf({ jobs: [{ id: 'j1' }] }), ctx)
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
    expect(bindings).toEqual([])
  })

  it('accounts a subagent-only wait under one local perAgent slot and releases it on settlement', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: { permissions: { allow: [] } },
      budget,
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let marks = 0
    let slotSignal: AbortSignal | undefined
    const wait: WaitSource = {
      async settle(input) {
        const runLocal = input.runLocal
        if (runLocal === undefined) throw new Error('local wait slot was not wired')
        await runLocal(input.signal, async (markDispatched) => {
          slotSignal = input.signal
          if (markDispatched === undefined) throw new Error('markDispatched was not wired')
          markDispatched()
          marks += 1
          entered.resolve()
          await release.promise
        })
        return {
          ...emptyWait(),
          subagents: [{ id: 'a1', status: 'completed' }],
        }
      },
    }
    const ctx = harness.context({ wait })

    const pending = settleWait(waitRequestOf({ subagents: ['a1'], timeout: 1000 }), ctx)
    await entered.promise
    const running = budget.snapshot()
    expect(marks).toBe(1)
    expect(slotSignal?.aborted).toBe(false)
    expect(running.agents['child']).toMatchObject({ running: 1, calls: 1, dispatched: 1 })
    expect(running.nodes).toEqual({})
    expect(Object.values(running.services).some((row) => row.running === 1)).toBe(true)

    release.resolve()
    const produced = await pending
    expect(produced.value).toMatchObject({ outcome: 'ready' })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 1 })
  })

  it('cancels a queued subagent-only local slot when the caller aborts', async () => {
    const budget = budgetOf({ perAgent: 1, perNode: 1, perService: 1 })
    const harness = await setup({
      access: { permissions: { allow: [] } },
      budget,
    })
    const held = await budget.acquire({ agent: 'child', node: 'other', service: 'hold' })
    const wait: WaitSource = {
      async settle(input) {
        const runLocal = input.runLocal
        if (runLocal === undefined) throw new Error('local wait slot was not wired')
        await runLocal(input.signal, async () => {
          throw new Error('cancelled local wait must not dispatch')
        })
        return emptyWait()
      },
    }
    const ctx = harness.context({ wait })

    const pending = settleWait(waitRequestOf({ subagents: ['a1'] }), ctx)
    await Promise.resolve()
    expect(budget.snapshot().queued).toBe(1)
    harness.controller.abort()

    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(budget.snapshot()).toMatchObject({ running: 1, queued: 0 })
    held.complete(0)
  })

  it('accounts one wait per destination node and passes the captured binding for each', async () => {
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
    const wait: WaitSource = {
      async settle(input) {
        const run = input.run
        if (run === undefined) throw new Error('wait slot was not wired')
        const byNode = new Map<string, string[]>()
        for (const job of input.jobs) {
          const ids = byNode.get(job.node)
          if (ids === undefined) byNode.set(job.node, [job.id])
          else ids.push(job.id)
        }
        await Promise.all(
          [...byNode].map(async ([node, ids]) => {
            await run(node, input.signal, async (binding) => {
              seen.push({ node, ...(binding === undefined ? {} : { binding }) })
              if (seen.length === 2) both.resolve()
              await release.promise
              return ids
            })
          }),
        )
        return {
          ...emptyWait(),
          jobs: input.jobs.map((job) => ({ ...job, status: 'completed' })),
        }
      },
    }
    const ctx = harness.context({ wait })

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
    expect(produced.value).toMatchObject({ outcome: 'ready' })
    expect(budget.snapshot()).toMatchObject({ running: 0, queued: 0, completed: 2 })
  })
})
