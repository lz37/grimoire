import {
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_MCP_START,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'
import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { createArcanist } from '#arcanist/runtime/compose'

import type { RequestBinding } from 'sigil'

import type { NodeRegistryPort, RpcPort } from '#arcanist/ports/types'
import type { ProgramBudgetOptions } from '#arcanist/runtime/budget'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { ProgramData } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

interface WorkspaceRow {
  readonly name: string
  readonly path: string
  readonly registration: string
}

interface RecordedRequest {
  readonly node: string
  readonly method: string
  readonly params: unknown
  readonly agent: string | undefined
  readonly binding: RequestBinding | undefined
}

interface ReadGate {
  readonly entered: Promise<void>
  open(): void
}

interface CallOptions {
  readonly agent?: string
  readonly program?: CallContext['program']
  readonly signal?: AbortSignal
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function makeBudget(overrides: Partial<ProgramBudgetOptions> = {}): ProgramBudget {
  return new ProgramBudget({
    maxCalls: 100,
    maxBytes: 1_000_000,
    perAgent: 4,
    perNode: 4,
    perService: 4,
    ...overrides,
  })
}

type ProgramInput = NonNullable<CallContext['program']>

function programFor(
  budget: ProgramBudget,
  options: { readonly maxBytes?: number; readonly version?: string | null } = {},
): ProgramInput {
  return {
    maxBytes: options.maxBytes ?? 1024,
    budget,
    ...(options.version === undefined ? {} : { version: options.version }),
  }
}

function createHarness() {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('parent')
  access.registerRoot('child')
  const nodeIds = new Map<string, string>([
    ['alpha', 'alpha-id'],
    ['beta', 'beta-id'],
  ])
  const workspaces = new Map<string, WorkspaceRow[]>([
    ['alpha', [{ name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-1' }]],
    ['beta', [{ name: 'other', path: '/roots/beta/other', registration: 'reg-beta-1' }]],
  ])
  const requests: RecordedRequest[] = []
  let readProgram: ProgramData | undefined = { status: 'complete', value: 'hello' }
  let held:
    | {
        readonly path: string
        readonly markEntered: () => void
        readonly released: Promise<void>
      }
    | undefined

  const infoOf = (node: string, row: WorkspaceRow) => ({
    name: row.name,
    path: row.path,
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
    registration: row.registration,
  })

  const findRow = (node: string, name?: string, path?: string): WorkspaceRow | undefined => {
    const rows = workspaces.get(node) ?? []
    if (name !== undefined) return rows.find((row) => row.name === name)
    if (path !== undefined) return rows.find((row) => row.path === path)
    return undefined
  }

  const resolvedPathOf = (node: string, input: Record<string, unknown> | undefined): string => {
    const path = typeof input?.path === 'string' ? input.path : ''
    const workspace = typeof input?.workspace === 'string' ? input.workspace : undefined
    if (workspace === undefined || path.startsWith('/')) return path
    const root = findRow(node, workspace)?.path ?? ''
    return root === '' ? path : `${root}/${path}`
  }

  const rpc: RpcPort = {
    async request<T>(
      node: string,
      method: string,
      params: unknown,
      options?: {
        readonly agent?: string
        readonly binding?: RequestBinding
        readonly beforeSend?: () => void
        readonly deadlineMs?: number
        readonly signal?: AbortSignal
        readonly mirror?: boolean
        readonly onEvent?: (event: unknown) => void
      },
    ): Promise<T> {
      options?.beforeSend?.()
      requests.push({
        node,
        method,
        params,
        agent: options?.agent,
        binding: options?.binding,
      })
      const input = recordOf(params)
      if (method === METHOD_FS_STAT) return { kind: 'file' } as T
      if (method === METHOD_FS_READ) {
        const path = typeof input?.path === 'string' ? input.path : ''
        if (held !== undefined && held.path === path) {
          held.markEntered()
          await held.released
        }
        return {
          path: resolvedPathOf(node, input),
          text: '1:hello',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
          ...(input?.program_bytes !== undefined && readProgram !== undefined
            ? { program: readProgram }
            : {}),
        } as T
      }
      if (method === METHOD_FS_WRITE) {
        return { path: resolvedPathOf(node, input), version: 'v-written' } as T
      }
      if (method === METHOD_WORKSPACE_LIST) {
        return {
          workspaces: (workspaces.get(node) ?? []).map((row) => infoOf(node, row)),
        } as T
      }
      if (method === METHOD_WORKSPACE_OPEN) {
        const name = typeof input?.name === 'string' ? input.name : undefined
        const path = typeof input?.path === 'string' ? input.path : undefined
        const row = findRow(node, name, path)
        if (row === undefined) throw new Error(`workspace open missing ${node}/${name ?? path}`)
        return infoOf(node, row) as T
      }
      if (method === METHOD_WORKSPACE_STATUS) {
        const name = typeof input?.name === 'string' ? input.name : undefined
        const row = findRow(node, name)
        if (row === undefined) throw new Error(`workspace status missing ${node}/${name}`)
        return {
          ...infoOf(node, row),
          page: {
            text: '1:repo',
            first_line: 1,
            last_line: 1,
            total_lines: 1,
            truncated: false,
          },
        } as T
      }
      if (method === METHOD_MCP_START) return { servers: [] } as T
      throw new Error(`unexpected rpc ${node} ${method}`)
    },
  }

  const registry: NodeRegistryPort = {
    async list() {
      return [...nodeIds.entries()].map(([name, nodeId]) => ({ name, online: true, nodeId }))
    },
    async info(name) {
      const nodeId = nodeIds.get(name)
      return nodeId === undefined ? undefined : { name, online: true, nodeId }
    },
    nodeId: (name) => nodeIds.get(name),
  }

  const ports: RuntimePorts = {
    access,
    rpc,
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
      async read() {
        throw new Error('image reads are not part of dispatch tests')
      },
    },
    wait: {
      async settle() {
        return {
          jobs: [],
          subagents: [],
          pendingJobs: [],
          pendingSubagents: [],
          outcome: 'ready',
        }
      },
    },
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const arcanist = createArcanist(ports)
  const specs = new Map(arcanist.toolSpecs.map((spec) => [spec.name, spec]))

  const call = (name: string, args: object, options: CallOptions = {}) => {
    const spec = specs.get(name)
    if (spec === undefined) throw new Error(`missing spec ${name}`)
    return spec.execute(
      args,
      arcanist.contextFor({
        agentId: options.agent ?? 'parent',
        signal: options.signal ?? new AbortController().signal,
        log: () => {},
        ...(options.program === undefined ? {} : { program: options.program }),
      }),
    )
  }

  const seed = async (target = 'ws:repo'): Promise<void> => {
    const listed = await call('ws_ls', {})
    expect(listed.isError).toBeUndefined()
    const set = await call('set_default_target', { target })
    expect(set.isError).toBeUndefined()
  }

  const holdRead = (path: string): ReadGate => {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    held = {
      path,
      markEntered: () => entered.resolve(),
      released: released.promise,
    }
    return { entered: entered.promise, open: () => released.resolve() }
  }

  return {
    access,
    arcanist,
    nodeIds,
    workspaces,
    requests,
    call,
    seed,
    holdRead,
    setReadProgram(program: ProgramData | undefined): void {
      readProgram = program
    },
  }
}

describe('dispatch B4 authority around the budget queue', () => {
  it('keeps a queued write on its pinned default while a new write uses the changed default', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'fresh.txt', content: 'old-default' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      const changed = await h.call(
        'set_default_target',
        { target: 'ws:other' },
        { agent: 'parent' },
      )
      expect(changed.isError).toBeUndefined()

      gate.open()
      const [heldRead, oldWrite] = await Promise.all([holder, queued])
      expect(heldRead.isError).toBeUndefined()
      expect(oldWrite.isError).toBeUndefined()

      const newWrite = await h.call(
        'write',
        { path: 'fresh.txt', content: 'new-default' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(newWrite.isError).toBeUndefined()

      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(2)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-1' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'fresh.txt',
        content: 'old-default',
        precondition: { kind: 'absent' },
      })
      expect(writes[1]).toMatchObject({
        node: 'beta',
        agent: 'parent',
        binding: { node_id: 'beta-id', workspace: 'other', registration: 'reg-beta-1' },
      })
      expect(writes[1]?.params).toMatchObject({
        workspace: 'other',
        path: 'fresh.txt',
        content: 'new-default',
        precondition: { kind: 'absent' },
      })

      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(3)
      expect(snapshot.completed).toBe(3)
      expect(snapshot.running).toBe(0)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(0)
      expect(snapshot.queuedPeak).toBe(1)
      expect(snapshot.agents['parent']).toMatchObject({ peak: 1, calls: 3, dispatched: 3 })
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after the Agent is revoked while it waits', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'revoked.txt', content: 'nope' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      await h.access.remove('parent')
      gate.open()
      expect((await holder).isError).toBeUndefined()
      const denied = await queued
      expect(denied.isError).toBe(true)
      expect(denied.value).toMatchObject({ code: 'target_denied' })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.calls).toBeGreaterThan(snapshot.dispatched)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledQueued).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const retry = await h.call(
        'write',
        { path: 'revoked.txt', content: 'again' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(retry.isError).toBe(true)
      expect(retry.value).toMatchObject({ code: 'target_denied' })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after a same-root rebind and binds a new write to the new registration', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'rebind.txt', content: 'stale' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      h.workspaces.set('alpha', [
        { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-2' },
      ])
      const rebound = await h.call(
        'ws_open',
        { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' },
        { agent: 'parent' },
      )
      expect(rebound.isError).toBeUndefined()

      gate.open()
      expect((await holder).isError).toBeUndefined()
      const stale = await queued
      expect(stale.isError).toBe(true)
      expect(stale.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const fresh = await h.call(
        'write',
        { path: 'rebind.txt', content: 'fresh' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(fresh.isError).toBeUndefined()
      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-2' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'rebind.txt',
        content: 'fresh',
        precondition: { kind: 'absent' },
      })
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after the node identity changes and binds a new write to the replacement', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'node.txt', content: 'stale' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      h.nodeIds.set('alpha', 'alpha-id-2')
      h.workspaces.set('alpha', [
        { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-new' },
      ])
      const relisted = await h.call('ws_ls', {}, { agent: 'parent' })
      expect(relisted.isError).toBeUndefined()

      gate.open()
      expect((await holder).isError).toBeUndefined()
      const stale = await queued
      expect(stale.isError).toBe(true)
      expect(stale.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const fresh = await h.call(
        'write',
        { path: 'node.txt', content: 'fresh' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(fresh.isError).toBeUndefined()
      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id-2', workspace: 'repo', registration: 'reg-alpha-new' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'node.txt',
        content: 'fresh',
        precondition: { kind: 'absent' },
      })
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
    } finally {
      budget.close()
    }
  })
})

describe('dispatch C1 bounded execution', () => {
  it('cancels a queued call and dispatches nothing for it after the holder settles', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const cancel = new AbortController()
      const cancelled = h.call(
        'write',
        { path: 'cancelled.txt', content: 'never' },
        {
          agent: 'parent',
          signal: cancel.signal,
          program: programFor(budget, { version: null }),
        },
      )
      await Promise.resolve()
      let snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(1)

      cancel.abort()
      const outcome = await cancelled
      expect(outcome.isError).toBe(true)
      expect(outcome.value).toMatchObject({
        code: 'cancelled',
        data: { reason: 'aborted', dispatched: false },
      })
      snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(0)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      expect(snapshot.running).toBe(1)
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])

      gate.open()
      expect((await holder).isError).toBeUndefined()
      await Promise.resolve()
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
    } finally {
      budget.close()
    }
  })

  it('returns a clearly limited result for aggregate byte overflow without retrying the read', async () => {
    const h = createHarness()
    const budget = makeBudget({ maxBytes: 4 })
    try {
      await h.seed()
      h.setReadProgram({ status: 'complete', value: '0123456789' })
      const result = await h.call(
        'read',
        { path: 'big.txt' },
        { agent: 'parent', program: programFor(budget, { maxBytes: 1024 }) },
      )
      expect(result.isError).toBeUndefined()
      expect(result.program).toEqual({ status: 'limit', reason: 'total_bytes' })
      expect(result.program?.value).toBeUndefined()
      const reads = h.requests.filter((request) => request.method === METHOD_FS_READ)
      expect(reads).toHaveLength(1)
      expect(reads[0]?.params).toMatchObject({ path: 'big.txt', program_bytes: 1024 })
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(0)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('does not publish an observation from a read whose aggregate budget overflowed to a later write', async () => {
    const h = createHarness()
    const firstBudget = makeBudget({ maxBytes: 4 })
    const nextBudget = makeBudget({ maxBytes: 1_048_576 })
    try {
      await h.seed()
      h.setReadProgram({ status: 'complete', value: '0123456789' })
      const overflow = await h.call(
        'read',
        { path: 'file.txt' },
        { agent: 'parent', program: programFor(firstBudget, { maxBytes: 1024 }) },
      )
      expect(overflow.isError).toBeUndefined()
      expect(overflow.program).toEqual({ status: 'limit', reason: 'total_bytes' })
      expect(firstBudget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 1,
        completed: 1,
        running: 0,
        withdrawn: 0,
        cancelled: 0,
      })

      const write = await h.call(
        'write',
        { path: 'file.txt', content: 'new' },
        { agent: 'parent', program: programFor(nextBudget, { version: 'v1' }) },
      )
      expect(write.isError).toBe(true)
      expect(write.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'not_observed' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      expect(h.requests.filter((request) => request.method === METHOD_FS_READ)).toHaveLength(1)
      expect(nextBudget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 0,
        completed: 0,
        withdrawn: 1,
      })
    } finally {
      firstBudget.close()
      nextBudget.close()
    }
  })

  it('records concurrent peaks across agents and lets a second agent finish while the first is held', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1, perNode: 2, perService: 2 })
    try {
      await h.seed()
      const gate = h.holdRead('slow.txt')
      const slow = h.call(
        'read',
        { path: 'slow.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const fast = await h.call(
        'read',
        { target: 'ws:repo', path: 'fast.txt' },
        { agent: 'child', program: programFor(budget) },
      )
      expect(fast.isError).toBeUndefined()

      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(1)
      expect(snapshot.queued).toBe(0)
      expect(snapshot.agents['parent']).toMatchObject({
        running: 1,
        peak: 1,
        calls: 1,
        dispatched: 1,
      })
      expect(snapshot.agents['child']).toMatchObject({
        running: 0,
        peak: 1,
        calls: 1,
        dispatched: 1,
      })
      expect(snapshot.nodes['alpha']).toMatchObject({
        running: 1,
        peak: 2,
        calls: 2,
        dispatched: 2,
      })
      expect(
        Object.values(snapshot.services).some(
          (service) => service.peak === 2 && service.calls === 2 && service.dispatched === 2,
        ),
      ).toBe(true)

      gate.open()
      expect((await slow).isError).toBeUndefined()
      snapshot = budget.snapshot()
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.running).toBe(0)
      expect(snapshot.nodes['alpha']?.peak).toBe(2)

      const fastRequest = h.requests.find((request) => {
        const params = recordOf(request.params)
        return request.method === METHOD_FS_READ && params?.path === 'fast.txt'
      })
      expect(fastRequest).toMatchObject({
        node: 'alpha',
        agent: 'child',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-1' },
      })
    } finally {
      budget.close()
    }
  })
})
