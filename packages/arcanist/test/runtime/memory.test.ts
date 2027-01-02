import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { parsePermissions } from '#arcanist/domain/permissions'
import { ProgramBudget } from '#arcanist/runtime/budget'

import { composedRuntime } from './target-stages-fixture.js'

import type { MemoryRequest, MemoryResult } from 'legendlore'

import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
import type { HostResultPort, StoredHostResult } from '#arcanist/ports/types'

const recallResult: MemoryResult = {
  source: 'local',
  items: [
    {
      id: 'first-id',
      revision: 'first-rev',
      kind: 'record',
      text: 'first line\nsecond line',
      time: '2026-02-01T00:00:00Z',
      actions: ['memory_edit', 'forget', 'memory_delete'],
    },
    {
      id: 'second-id',
      revision: 'second-rev',
      kind: 'record',
      text: 'another fixture',
      time: '2026-01-01T00:00:00Z',
      actions: ['memory_edit', 'forget', 'memory_delete'],
    },
  ],
}

const mutations = [
  {
    name: 'retain',
    args: { text: 'synthetic note' },
    request: { action: 'retain', text: 'synthetic note' },
  },
  {
    name: 'memory_edit',
    args: { id: 'first-id', revision: 'first-rev', text: 'updated note' },
    request: { action: 'memory_edit', id: 'first-id', revision: 'first-rev', text: 'updated note' },
  },
  {
    name: 'forget',
    args: { id: 'first-id', revision: 'first-rev' },
    request: { action: 'forget', id: 'first-id', revision: 'first-rev' },
  },
  {
    name: 'memory_delete',
    args: { id: 'fixture-source', revision: 'source-rev', scope: 'source' },
    request: {
      action: 'memory_delete',
      id: 'fixture-source',
      revision: 'source-rev',
      scope: 'source',
    },
  },
] as const satisfies readonly { name: string; args: object; request: MemoryRequest }[]

const repo: MemoryBinding = {
  target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
  nodeId: 'alpha-id',
  root: '/roots/alpha/repo',
  registration: 'registration-1',
}

function setup(port: Partial<MemoryPort> = {}) {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('root')
  const execute = vi.fn(
    async (...input: Parameters<MemoryPort['execute']>): Promise<MemoryResult> => {
      if (port.execute !== undefined) return port.execute(...input)
      const [, request] = input
      return request.action === 'recall'
        ? recallResult
        : { source: 'local', id: 'receipt-id', revision: 'receipt-rev', status: 'complete' }
    },
  )
  const memory: MemoryPort = {
    capabilities: { sourceDelete: true },
    canWrite: (agentId) => agentId === 'root',
    available: () => false,
    ...port,
    execute,
  }
  return { access, memory, execute }
}

describe('memory contract calls', () => {
  it('recalls on the default target only and pages the display without forwarding its selector', async () => {
    const { access, memory, execute } = setup()
    const { call } = composedRuntime(access, { memory })
    await expect(call('recall', {}, 'root')).resolves.toMatchObject({
      isError: true,
      value: { code: 'target_invalid', data: { reason: 'target_missing' } },
    })
    expect(execute).not.toHaveBeenCalled()

    await access.setDefaultTarget('root', { kind: 'node', node: 'alpha' })
    await expect(call('recall', {}, 'root')).resolves.toMatchObject({ value: recallResult })
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { kind: 'node', node: 'alpha' }, nodeId: 'alpha-id' }),
      { action: 'recall' },
    )

    const page = await call('recall', { query: 'line', limit: 2, selector: ['2-3'] }, 'root')
    expect(page.value).toMatchObject({
      ...recallResult,
      first_line: 2,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    expect(page.value).not.toHaveProperty('next_selector')
    expect(page.execution).toBeUndefined()
    expect(page.text).toContain('2:{"id":"first-id","revision":"first-rev"')
    expect(page.text).toContain('first line\\nsecond line')
    expect(page.text).toContain('3:{"id":"second-id","revision":"second-rev"')
    expect(page.text).not.toContain('next: ')
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), {
      action: 'recall',
      query: 'line',
      limit: 2,
    })

    await expect(call('recall', { match: 'all', limit: 3 }, 'root')).resolves.toMatchObject({
      value: { first_line: 1 },
    })
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), {
      action: 'recall',
      match: 'all',
      limit: 3,
    })
  })

  it('publishes a continued recall page to the trusted result store', async () => {
    const storedBodies: string[] = []
    const hostResults: HostResultPort = {
      async list() {
        throw new Error('list is not part of this snapshot')
      },
      async read() {
        throw new Error('read is not part of this snapshot')
      },
      async store(_agent, body): Promise<StoredHostResult> {
        storedBodies.push(body)
        return {
          id: 'snapshot-1',
          bytes: Buffer.byteLength(body),
          lines: body.split('\n').length,
          closed: true,
          source_complete: true,
          head_dropped: false,
          partial_first_line: false,
        }
      },
    }
    const { access, memory, execute } = setup()
    const { call } = composedRuntime(access, { memory, hostResults })
    await access.setDefaultTarget('root', { kind: 'node', node: 'alpha' })
    const page = await call('recall', { query: 'line', limit: 2, selector: ['2'] }, 'root')
    expect(page.value).not.toHaveProperty('next_selector')
    expect(page.value).toMatchObject({ truncated: true })
    expect(page.execution?.stored).toMatchObject({
      target: 'result',
      selector: ['3-3'],
    })
    expect(page.text).toContain('next: read')
    expect(storedBodies).toHaveLength(1)
    expect(storedBodies[0]).toContain('"id":"first-id"')
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), {
      action: 'recall',
      query: 'line',
      limit: 2,
    })
  })

  it('looks up a retained receipt on its original target without rendering memory items', async () => {
    const status = {
      source: 'test-provider',
      id: 'saved-id',
      revision: 'saved-rev',
      status: 'processing',
      note: 'Processing.',
    } satisfies MemoryResult
    const { access, memory, execute } = setup({
      async execute({ target }, request) {
        if (target.kind !== 'node' || target.node !== 'alpha') {
          throw new CoreError('gone', 'unknown receipt')
        }
        if (request.action === 'retain') return { ...status, status: 'accepted' }
        if (request.action === 'recall' && request.receipt === status.id) {
          return { ...status, items: recallResult.items }
        }
        throw new CoreError('gone', 'unknown receipt')
      },
    })
    const { call } = composedRuntime(access, { memory })
    const target = 'node:alpha'
    const saved = await call(
      'retain',
      { targets: [target], text: 'note awaiting extraction' },
      'root',
    )
    if (!isRecord(saved.value) || typeof saved.value.id !== 'string') {
      throw new Error('retain did not return an id')
    }
    const receipt = saved.value.id
    const page = await call('recall', { targets: [target], receipt }, 'root')
    expect(page.value).toMatchObject(status)
    expect(page.value).not.toHaveProperty('items')
    expect(page.value).not.toHaveProperty('next_selector')
    expect(page.text).not.toContain('first-id')
    expect(page.text).toContain(`"status":"processing"`)
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { kind: 'node', node: 'alpha' }, nodeId: 'alpha-id' }),
      { action: 'recall', receipt },
    )
    await expect(
      call('recall', { targets: ['node:beta'], receipt }, 'root'),
    ).resolves.toMatchObject({
      isError: true,
      value: { code: 'gone' },
    })
  })

  it.each(mutations)(
    '$name needs an explicit target and actual root authority',
    async ({ name, args, request }) => {
      const { access, memory, execute } = setup()
      await access.setDefaultTarget('root', { kind: 'global' })
      await access.registerManaged('child', { permissions: {} })
      const { call } = composedRuntime(access, { memory })

      await expect(call(name, args, 'root')).resolves.toMatchObject({
        isError: true,
        value: { code: 'bad_frame', data: { field: 'targets' } },
      })
      await expect(call(name, { ...args, targets: ['global'] }, 'child')).resolves.toMatchObject({
        isError: true,
        value: { code: 'target_denied', data: { reason: 'memory_write_denied' } },
      })
      expect(execute).not.toHaveBeenCalled()

      const write = await call(name, { ...args, targets: ['global'] }, 'root')
      expect(write).toMatchObject({
        value: { source: 'local', id: 'receipt-id', revision: 'receipt-rev' },
      })
      expect(write.text).toBe(JSON.stringify(write.value))
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ target: { kind: 'global' }, agentId: 'root' }),
        request,
      )
      await expect(call('recall', { targets: ['global'] }, 'child')).resolves.toMatchObject({
        value: recallResult,
      })
    },
  )

  it('maps local deletion to record and rejects source scope without capability', async () => {
    const { access, memory, execute } = setup({ capabilities: { sourceDelete: false } })
    const { call } = composedRuntime(access, { memory })
    await expect(
      call(
        'memory_delete',
        { targets: ['global'], id: 'first-id', revision: 'first-rev', scope: 'source' },
        'root',
      ),
    ).resolves.toMatchObject({ isError: true, value: { code: 'bad_frame' } })
    expect(execute).not.toHaveBeenCalled()
    await expect(
      call('memory_delete', { targets: ['global'], id: 'first-id', revision: 'first-rev' }, 'root'),
    ).resolves.toMatchObject({ value: { source: 'local' } })
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      action: 'memory_delete',
      id: 'first-id',
      revision: 'first-rev',
      scope: 'record',
    })
  })

  it.each([
    ['recall', { automatic: true }, 'bad_frame'],
    ['recall', { query: '  ' }, 'bad_frame'],
    ['recall', { receipt: '  ' }, 'bad_frame'],
    ['recall', { receipt: 'saved-id', query: 'note' }, 'bad_frame'],
    ['recall', { receipt: 'saved-id', limit: 1 }, 'bad_frame'],
    ['recall', { receipt: 'saved-id', match: 'all' }, 'bad_frame'],
    ['recall', { match: 'some' }, 'bad_frame'],
    ['recall', { limit: 0 }, 'bad_frame'],
    ['recall', { limit: 1.5 }, 'bad_frame'],
    ['recall', { limit: Number.MAX_SAFE_INTEGER + 1 }, 'bad_frame'],
    ['recall', { selector: ['raw', 'folded:1-2'] }, 'bad_frame'],
    ['retain', { text: '\n\t ' }, 'bad_frame'],
    ['forget', { id: 'first-id', revision: '' }, 'bad_frame'],
    ['memory_delete', { id: 'first-id', revision: 'first-rev', scope: 'project' }, 'bad_frame'],
    ['memory_delete', { id: 'first-id', revision: 'first-rev' }, 'bad_frame'],
  ] as const)('rejects malformed %s arguments before the provider', async (name, args, code) => {
    const { access, memory, execute } = setup()
    const { call } = composedRuntime(access, { memory })
    await expect(call(name, { targets: ['global'], ...args }, 'root')).resolves.toMatchObject({
      isError: true,
      value: { code },
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects the result target for recall before the provider', async () => {
    const { access, memory, execute } = setup()
    const { call } = composedRuntime(access, { memory })
    await expect(call('recall', { targets: ['result'] }, 'root')).resolves.toMatchObject({
      isError: true,
      value: { code: 'target_invalid' },
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('forwards recall limits above 100 and memory bodies above 64 KiB', async () => {
    const { access, memory, execute } = setup()
    const { call } = composedRuntime(access, { memory })
    await expect(
      call('recall', { targets: ['global'], limit: 101 }, 'root'),
    ).resolves.toMatchObject({
      value: recallResult,
    })
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), { action: 'recall', limit: 101 })

    const text = '\u754c'.repeat(21_846)
    await expect(call('retain', { targets: ['global'], text }, 'root')).resolves.toMatchObject({
      value: { source: 'local', id: 'receipt-id', revision: 'receipt-rev' },
    })
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), { action: 'retain', text })
    await expect(
      call(
        'memory_edit',
        { targets: ['global'], id: 'first-id', revision: 'first-rev', text },
        'root',
      ),
    ).resolves.toMatchObject({
      value: { source: 'local', id: 'receipt-id', revision: 'receipt-rev' },
    })
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), {
      action: 'memory_edit',
      id: 'first-id',
      revision: 'first-rev',
      text,
    })
  })

  it('does not expose memory tools when the host does not mount a provider', () => {
    const { access } = setup()
    const { arcanist } = composedRuntime(access)
    const memoryNames = new Set(
      CONTRACTS.filter(({ adapter }) => adapter.startsWith('memory.')).map(({ name }) => name),
    )
    expect(memoryNames.size).toBeGreaterThan(0)
    expect(arcanist.memoryTargets('root')).toEqual([])
    expect(arcanist.toolSpecs.filter(({ name }) => memoryNames.has(name))).toEqual([])
    expect(arcanist.toolSpecs.some(({ name }) => name === 'read')).toBe(true)
  })
})

describe('memory dispatch authority', () => {
  it('discovers only authorized concrete bindings and refuses a duplicate workspace name', async () => {
    const { access, memory, execute } = setup()
    await access.registerManaged('child', {
      permissions: parsePermissions({ allow: ['node:alpha'], deny: ['ws:private'] }),
    })
    await access.registerManaged('workspace-only', {
      permissions: parsePermissions({ allow: ['ws:repo'] }),
    })
    await access.registerManaged('none', { permissions: parsePermissions({ allow: [] }) })
    const { arcanist, call } = composedRuntime(access, {
      memory,
      workspaceList: (node) => [
        { name: 'repo', path: `/roots/${node}/repo`, registration: 'registration-1' },
        ...(node === 'alpha'
          ? [
              { name: 'private', path: '/roots/alpha/private', registration: 'private-1' },
              { name: 'unbound', path: '/roots/alpha/unbound' },
            ]
          : []),
      ],
    })
    await call('ws_ls', { target: 'node:alpha' }, 'root')
    expect(arcanist.memoryTargets('root')).toContainEqual({ target: { kind: 'global' } })
    expect(arcanist.memoryTargets('child')).toEqual([
      { target: { kind: 'node', node: 'alpha' }, nodeId: 'alpha-id' },
      repo,
    ])
    expect(arcanist.memoryTargets('workspace-only')).toEqual([repo])
    expect(arcanist.memoryTargets('none')).toEqual([])
    for (const [agent, target, code] of [
      ['workspace-only', 'node:alpha', 'target_denied'],
      ['workspace-only', 'global', 'target_denied'],
      ['child', 'ws:private', 'target_denied'],
      ['root', 'ws:unbound', 'precondition_failed'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each denial settles before the next call
      await expect(call('recall', { targets: [target] }, agent)).resolves.toMatchObject({
        isError: true,
        value: { code },
      })
    }
    expect(execute).not.toHaveBeenCalled()
    await expect(call('recall', { targets: ['ws:repo'] }, 'workspace-only')).resolves.toMatchObject(
      {
        value: recallResult,
      },
    )
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining(repo), { action: 'recall' })

    // Seeing the second registration invalidates a previously captured route, even
    // when the Agent cannot see the other node.
    await call('ws_ls', { target: 'node:beta' }, 'root')
    expect(arcanist.memoryTargets('workspace-only')).toEqual([])
    expect(() => arcanist.checkMemory('workspace-only', repo)).toThrowError(
      expect.objectContaining({ code: 'precondition_failed' }),
    )
    await expect(call('recall', { targets: ['ws:repo'] }, 'workspace-only')).resolves.toMatchObject(
      {
        isError: true,
        value: { code: 'target_invalid', data: { reason: 'workspace_ambiguous' } },
      },
    )
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not release data from a workspace replaced during a recall', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { access, memory } = setup({
      async execute() {
        entered.resolve()
        await release.promise
        return recallResult
      },
    })
    let registration = 'registration-1'
    const { call } = composedRuntime(access, {
      memory,
      workspaceList: () => [{ name: 'repo', path: '/roots/alpha/repo', registration }],
    })
    await call('ws_ls', { target: 'node:alpha' }, 'root')
    const pending = call('recall', { targets: ['ws:repo'] }, 'root')
    try {
      await entered.promise
      registration = 'registration-2'
      await call('ws_ls', { target: 'node:alpha' }, 'root')
    } finally {
      release.resolve()
    }
    const denied = await pending
    expect(denied).toMatchObject({ isError: true, value: { code: 'precondition_failed' } })
    expect(denied.text).not.toContain('first-id')
  })

  it('reports unknown completion when a dispatched write is cancelled before delivery', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { access, memory, execute } = setup({
      async execute() {
        entered.resolve()
        await release.promise
        return { source: 'local', id: 'in-flight-id', revision: 'in-flight-rev' }
      },
    })
    const { call } = composedRuntime(access, { memory })
    const abort = new AbortController()
    const pending = call('retain', { targets: ['global'], text: 'in-flight note' }, 'root', {
      signal: abort.signal,
    })
    try {
      await entered.promise
      abort.abort()
    } finally {
      release.resolve()
    }
    const cancelled = await pending
    expect(cancelled).toMatchObject({
      isError: true,
      value: { code: 'cancelled' },
      execution: { recovery: 'unknown' },
    })
    expect(cancelled.text).not.toContain('in-flight-id')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('does not dispatch a queued write from a previous activation of the same Agent', async () => {
    const admitted = Promise.withResolvers<void>()
    let activation = Symbol()
    const { access, memory, execute } = setup({
      capture() {
        const original = activation
        admitted.resolve()
        return () => {
          if (activation !== original) throw new CoreError('target_denied', 'activation changed')
        }
      },
    })
    const { call } = composedRuntime(access, { memory })
    const budget = new ProgramBudget({
      maxCalls: 3,
      maxBytes: 1024,
      perAgent: 1,
      perNode: 1,
      perService: 1,
    })
    try {
      const blocker = await budget.acquire({ agent: 'root' })
      const pending = call('retain', { targets: ['global'], text: 'old activation' }, 'root', {
        program: { maxBytes: 1024, budget },
      })
      await admitted.promise
      activation = Symbol()
      blocker.complete(0)
      await expect(pending).resolves.toMatchObject({
        isError: true,
        value: { code: 'target_denied' },
      })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      budget.close()
    }
  })

  it.each([
    { tool: 'node_info', args: { target: 'node:alpha' }, value: { name: 'alpha' } },
    {
      tool: 'ws_open',
      args: { target: 'node:alpha', path: '/roots/alpha/repo' },
      value: { target: 'ws:repo' },
    },
  ])('discards $tool memory events from a previous activation', async ({ tool, args, value }) => {
    let activation = Symbol()
    const opened = vi.fn<NonNullable<MemoryPort['opened']>>()
    const { access, memory } = setup({
      opened,
      capture() {
        const original = activation
        return () => {
          if (activation !== original) throw new CoreError('target_denied', 'activation changed')
        }
      },
    })
    const { call } = composedRuntime(access, { memory })
    const budget = new ProgramBudget({
      maxCalls: 3,
      maxBytes: 1024,
      perAgent: 1,
      perNode: 1,
      perService: 1,
    })
    try {
      const blocker = await budget.acquire({ agent: 'root' })
      const pending = call(tool, args, 'root', { program: { maxBytes: 1024, budget } })
      activation = Symbol()
      blocker.complete(0)
      await expect(pending).resolves.toMatchObject({ value })
      expect(opened).not.toHaveBeenCalled()

      await expect(call(tool, args, 'root')).resolves.toMatchObject({ value })
      expect(opened).toHaveBeenCalledOnce()
    } finally {
      budget.close()
    }
  })

  it('offers only successfully addressed nodes and workspaces for later recall', async () => {
    const opened = vi.fn<NonNullable<MemoryPort['opened']>>()
    const { access, memory, execute } = setup({ opened })
    await access.registerManaged('child', {
      permissions: parsePermissions({ allow: ['node:alpha'], deny: ['ws:repo'] }),
    })
    const { call } = composedRuntime(access, { memory })
    await call('node_info', { target: 'global' }, 'root')
    await call('node_info', { target: 'node:missing' }, 'root')
    expect(opened).not.toHaveBeenCalled()

    await call('node_info', { target: 'node:alpha' }, 'root')
    expect(opened).toHaveBeenCalledExactlyOnceWith('root', {
      target: { kind: 'node', node: 'alpha' },
      nodeId: 'alpha-id',
    })
    const childOpen = await call(
      'ws_open',
      { target: 'node:alpha', path: '/roots/alpha/repo' },
      'child',
    )
    expect(childOpen.value).toMatchObject({ target: null })
    expect(opened).toHaveBeenCalledTimes(1)
    const rootOpen = await call(
      'ws_open',
      { target: 'node:alpha', path: '/roots/alpha/repo' },
      'root',
    )
    expect(rootOpen.value).toMatchObject({ target: 'ws:repo' })
    expect(opened).toHaveBeenLastCalledWith('root', repo)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(execute).not.toHaveBeenCalled()
  })
})
