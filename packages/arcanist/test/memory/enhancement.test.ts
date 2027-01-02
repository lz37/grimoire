import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { MemoryRuntime } from '#arcanist/memory/runtime'

import { rpcFixture } from '../support/rpc.js'

import type {
  LegendContext,
  MemoryContextItem,
  MemoryItem,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from 'legendlore'
import type { WorkspaceIdentityResult } from 'sigil'

import type { MemoryConfig } from '#arcanist/memory/runtime'
import type { MemoryBinding } from '#arcanist/ports/memory'

const state = vi.hoisted(() => ({
  requests: [] as { readonly space: string; readonly request: MemoryRequest }[],
  items: undefined as MemoryResult['items'],
  spaceItems: undefined as Readonly<Record<string, MemoryResult['items']>> | undefined,
  hangSpace: undefined as string | undefined,
  context: undefined as MemoryResult['context'],
  contextChecks: [] as string[],
  currentContext: true,
  requestTimeoutMs: undefined as number | undefined,
  waitForAbort: false,
  aborted: false,
  hangEnhancement: false,
  enhancementSignalSeen: false,
  enhancementResolvedMainActive: false,
  lastContext: undefined as LegendContext | undefined,
}))

vi.mock('legendlore', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, createMemoryService: () => memoryService() }
})

function memoryService(): MemoryService {
  return {
    capabilities: { sourceDelete: false },
    generation: 1,
    async execute(ctx, request) {
      state.requests.push({ space: ctx.space, request })
      state.lastContext = ctx
      if (state.hangSpace === ctx.space) {
        if (ctx.signal.aborted) {
          state.aborted = true
          throw new Error('aborted')
        }
        const waiting = Promise.withResolvers<MemoryResult>()
        ctx.signal.addEventListener(
          'abort',
          () => {
            state.aborted = true
            waiting.reject(new Error('aborted'))
          },
          { once: true },
        )
        return await waiting.promise
      }
      if (state.hangEnhancement && request.action === 'recall' && request.enhance !== undefined) {
        const optional = ctx.enhancementSignal
        if (optional === undefined) {
          if (ctx.signal.aborted) {
            state.aborted = true
            throw new Error('aborted')
          }
          const waiting = Promise.withResolvers<MemoryResult>()
          ctx.signal.addEventListener(
            'abort',
            () => {
              state.aborted = true
              waiting.reject(new Error('aborted'))
            },
            { once: true },
          )
          return await waiting.promise
        }
        state.enhancementSignalSeen = true
        if (optional.aborted) {
          if (ctx.signal.aborted) {
            state.aborted = true
            throw new Error('aborted')
          }
          state.enhancementResolvedMainActive = true
          const ordinary: MemoryResult = { source: 'test-memory' }
          if (state.items !== undefined) ordinary.items = state.items
          return ordinary
        }
        const waiting = Promise.withResolvers<MemoryResult>()
        optional.addEventListener(
          'abort',
          () => {
            queueMicrotask(() => {
              if (ctx.signal.aborted) {
                state.aborted = true
                waiting.reject(new Error('aborted'))
              } else {
                state.enhancementResolvedMainActive = true
                const ordinary: MemoryResult = { source: 'test-memory' }
                if (state.items !== undefined) ordinary.items = state.items
                waiting.resolve(ordinary)
              }
            })
          },
          { once: true },
        )
        return await waiting.promise
      }
      if (state.waitForAbort) {
        if (ctx.signal.aborted) {
          state.aborted = true
          throw new Error('aborted')
        }
        const waiting = Promise.withResolvers<MemoryResult>()
        ctx.signal.addEventListener(
          'abort',
          () => {
            state.aborted = true
            waiting.reject(new Error('aborted'))
          },
          { once: true },
        )
        return await waiting.promise
      }
      const result: MemoryResult = { source: 'test-memory' }
      const items = state.spaceItems?.[ctx.space] ?? state.items
      if (items !== undefined) result.items = items
      if (state.context !== undefined) result.context = state.context
      return result
    },
    async status() {
      return { source: 'test-memory' }
    },
    current: () => true,
    currentContext: (_space, entry) => {
      state.contextChecks.push(entry.text)
      return state.currentContext
    },
    close: () => {},
    ...(state.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: state.requestTimeoutMs }),
  }
}

function item(text: string): MemoryItem {
  return {
    id: 'item-1',
    revision: 'item-rev',
    kind: 'record',
    text,
    time: '2026-12-28T00:00:00Z',
    actions: [],
  }
}

function contextItem(kind: MemoryContextItem['kind'], text: string): MemoryContextItem {
  return {
    kind,
    text,
    evidence: [{ id: 'evidence-1', revision: 'evidence-rev' }],
  }
}

interface SetupOptions {
  readonly routes?: readonly MemoryBinding[]
  readonly probe?: (workspace: string) => WorkspaceIdentityResult | Promise<WorkspaceIdentityResult>
}

async function setup(config: MemoryConfig = {}, options: SetupOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'grimoire-memory-enhancement-'))
  const access = new MemoryAgentAccessStore()
  access.registerRoot('root')
  await access.registerManaged('child', { permissions: {} })
  const globalRoute: MemoryBinding = { target: { kind: 'global' } }
  const nodeRoute: MemoryBinding = {
    target: { kind: 'node', node: 'alpha' },
    nodeId: 'alpha-id',
  }
  const routes = [...(options.routes ?? [globalRoute, nodeRoute])]
  const memory = new MemoryRuntime(
    {
      access,
      isRoot: (id) => id === 'root',
      isNodeOnline: () => true,
      arcanist: () => ({ checkMemory: () => {}, memoryTargets: () => routes }),
      rpc: rpcFixture((_node, _method, _params, requestOptions) => {
        const workspace = requestOptions?.binding?.workspace
        if (options.probe === undefined || workspace === undefined) {
          throw new Error('unexpected workspace identity probe')
        }
        return options.probe(workspace)
      }),
    },
    directory,
    config,
  )
  memory.claim('root')
  memory.claim('child')
  const signal = new AbortController().signal
  return {
    globalRoute,
    nodeRoute,
    routes,
    memory,
    step: (agentId: string, firstText: string, parent = signal) =>
      memory.beforeStep(agentId, [{ user: true, partCount: 1, firstText }], parent),
    recall: (agentId: string, request: MemoryRequest) =>
      memory.execute({ ...globalRoute, agentId, signal, check: () => {} }, request),
    async close() {
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

beforeEach(() => {
  state.requests.length = 0
  state.contextChecks.length = 0
  state.items = undefined
  state.spaceItems = undefined
  state.hangSpace = undefined
  state.context = undefined
  state.currentContext = true
  state.requestTimeoutMs = undefined
  state.waitForAbort = false
  state.aborted = false
  state.hangEnhancement = false
  state.enhancementSignalSeen = false
  state.enhancementResolvedMainActive = false
  state.lastContext = undefined
})

describe('role-based automatic memory enhancement', () => {
  it('reflects a rooted initial context only in Global and recalculates after compaction', async () => {
    state.items = [item('qualified fact')]
    state.context = [contextItem('reflect', 'synthesized background')]
    const fixture = await setup({ rootRecall: 'reflect' })
    try {
      const first = await fixture.step('root', 'inspect release')
      expect(first).toContain('qualified fact')
      expect(first).toContain('synthesized background')
      expect(first).toContain('reflect (possibly stale background), test-memory')
      expect(state.requests).toEqual([
        {
          space: 'global',
          request: {
            action: 'recall',
            automatic: true,
            query: 'inspect release',
            limit: 10,
            enhance: 'reflect',
          },
        },
      ])
      expect(state.contextChecks).toEqual(['synthesized background'])

      fixture.memory.compacted('root')
      state.requests.length = 0
      state.contextChecks.length = 0
      const refreshed = await fixture.step('root', 'continue')
      expect(refreshed).toContain('synthesized background')
      expect(state.requests).toEqual([
        {
          space: 'global',
          request: {
            action: 'recall',
            automatic: true,
            query: 'inspect release',
            limit: 10,
            enhance: 'reflect',
          },
        },
      ])
      expect(state.contextChecks).toEqual(['synthesized background'])
    } finally {
      await fixture.close()
    }
  })

  it('uses the independent child mode across every authorized space', async () => {
    state.items = [item('qualified fact')]
    state.context = [contextItem('reflect', 'child synthesis')]
    const fixture = await setup({ rootRecall: 'recall', childRecall: 'reflect' })
    try {
      await fixture.step('child', 'inspect release')
      expect(state.requests.map(({ space }) => space).toSorted()).toEqual([
        'global',
        'node:alpha-id',
      ])
      for (const { request } of state.requests) {
        expect(request).toEqual({
          action: 'recall',
          automatic: true,
          query: 'inspect release',
          limit: 3,
          enhance: 'reflect',
        })
      }
    } finally {
      await fixture.close()
    }
  })

  it('keeps manual reads plain and never auto-sends when automatic recall is disabled', async () => {
    state.items = [item('manual fact')]
    const fixture = await setup({
      autoRecall: false,
      rootRecall: 'reflect',
      childRecall: 'reflect',
      mentalModels: true,
    })
    try {
      expect(await fixture.step('root', 'inspect release')).toBeUndefined()
      expect(state.requests).toEqual([])
      const result = await fixture.recall('root', { action: 'recall', query: 'manual fact' })
      expect(result.items).toMatchObject([{ text: 'manual fact' }])
      expect(state.requests).toEqual([
        { space: 'global', request: { action: 'recall', query: 'manual fact' } },
      ])
    } finally {
      await fixture.close()
    }
  })

  it('reads existing mental models for an open event only when opted in', async () => {
    state.items = [item('recent fact')]
    state.context = [contextItem('mental_model', 'existing mental model')]
    const fixture = await setup({
      rootRecall: 'reflect',
      childRecall: 'reflect',
      mentalModels: true,
    })
    try {
      await fixture.step('root', 'inspect release')
      state.requests.length = 0
      state.contextChecks.length = 0
      state.items = [{ ...item('node recent fact'), id: 'item-2' }]
      state.context = [contextItem('mental_model', 'open event mental model')]
      fixture.memory.opened('root', fixture.nodeRoute)
      const delivered = await fixture.step('root', 'continue')
      expect(delivered).toContain('open event mental model')
      expect(state.requests).toEqual([
        {
          space: 'node:alpha-id',
          request: {
            action: 'recall',
            automatic: true,
            query: undefined,
            limit: 5,
            enhance: 'mental_models',
          },
        },
      ])
    } finally {
      await fixture.close()
    }

    const plain = await setup({ mentalModels: false })
    try {
      await plain.step('root', 'inspect release')
      state.requests.length = 0
      plain.memory.opened('root', plain.nodeRoute)
      await plain.step('root', 'continue')
      expect(state.requests).toHaveLength(1)
      expect(state.requests[0]?.request).not.toHaveProperty('enhance')
    } finally {
      await plain.close()
    }
  })

  it('drops context that fails the delivery-time provenance check', async () => {
    state.items = [item('qualified fact')]
    state.context = [contextItem('reflect', 'stale synthesis')]
    state.currentContext = false
    const fixture = await setup({ rootRecall: 'reflect' })
    try {
      const delivered = await fixture.step('root', 'inspect release')
      expect(delivered).toContain('qualified fact')
      expect(delivered).not.toContain('stale synthesis')
      expect(state.contextChecks).toEqual(['stale synthesis'])
    } finally {
      await fixture.close()
    }
  })

  it.each([
    { name: 'the default 900ms budget', requestTimeoutMs: undefined, early: 0, deadline: 675 },
    {
      name: 'an explicit 5000ms service timeout',
      requestTimeoutMs: 5000,
      early: 900,
      deadline: 3750,
    },
  ])('keeps qualified recall when enhancement hangs under $name', async (input) => {
    state.items = [item('qualified fact')]
    state.context = [contextItem('reflect', 'synthesized background')]
    state.hangEnhancement = true
    const fixture = await setup({ rootRecall: 'reflect' })
    try {
      state.requestTimeoutMs = input.requestTimeoutMs
      vi.useFakeTimers()
      const pending = fixture.step('root', 'inspect release')
      // oxlint-disable-next-line no-await-in-loop -- flush the worker microtasks until the service waits on the enhancement signal
      for (let index = 0; index < 20; index++) await Promise.resolve()
      if (input.early > 0) {
        await vi.advanceTimersByTimeAsync(input.early)
        expect(state.enhancementResolvedMainActive).toBe(false)
        await vi.advanceTimersByTimeAsync(input.deadline - input.early)
      } else {
        await vi.advanceTimersByTimeAsync(input.deadline)
      }
      await Promise.resolve()
      expect(state.enhancementSignalSeen).toBe(true)
      expect(state.enhancementResolvedMainActive).toBe(true)
      const delivered = await pending
      expect(delivered).toContain('qualified fact')
      expect(delivered).not.toContain('synthesized background')
      expect(state.contextChecks).toEqual([])
      expect(state.requests).toEqual([
        {
          space: 'global',
          request: {
            action: 'recall',
            automatic: true,
            query: 'inspect release',
            limit: 10,
            enhance: 'reflect',
          },
        },
      ])
    } finally {
      vi.useRealTimers()
      await fixture.close()
    }
  })

  it.each([
    {
      name: 'plain recall with the default budget',
      rootRecall: 'recall' as const,
      requestTimeoutMs: undefined,
      deadline: 900,
    },
    {
      name: 'enhanced recall with the default budget',
      rootRecall: 'reflect' as const,
      requestTimeoutMs: undefined,
      deadline: 900,
    },
    {
      name: 'plain recall with an explicit service timeout',
      rootRecall: 'recall' as const,
      requestTimeoutMs: 5000,
      deadline: 5000,
    },
  ])('honors $name when the service hangs', async (input) => {
    const fixture = await setup({ rootRecall: input.rootRecall })
    try {
      state.requestTimeoutMs = input.requestTimeoutMs
      state.waitForAbort = true
      vi.useFakeTimers()
      const pending = fixture.step('root', 'inspect release')
      // oxlint-disable-next-line no-await-in-loop -- flush the worker microtasks until the service waits on the signal
      for (let index = 0; index < 20; index++) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(input.deadline - 1)
      expect(state.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.aborted).toBe(true)
      expect(await pending).toBeUndefined()
    } finally {
      vi.useRealTimers()
      await fixture.close()
    }
  })

  it('keeps a fast space when a slower space reaches the explicit provider timeout', async () => {
    state.spaceItems = {
      global: [item('fast global fact')],
      'node:alpha-id': [item('slow node fact')],
    }
    state.hangSpace = 'node:alpha-id'
    state.requestTimeoutMs = 5000
    const fixture = await setup({ rootRecall: 'recall', childRecall: 'recall' })
    try {
      vi.useFakeTimers()
      const pending = fixture.step('child', 'inspect release')
      // oxlint-disable-next-line no-await-in-loop -- flush the worker microtasks until the slow space waits on its signal
      for (let index = 0; index < 20; index++) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(4999)
      expect(state.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.aborted).toBe(true)
      const delivered = await pending
      expect(delivered).toContain('fast global fact')
      expect(delivered).not.toContain('slow node fact')
      expect(state.requests.map(({ space }) => space).toSorted()).toEqual([
        'global',
        'node:alpha-id',
      ])
    } finally {
      vi.useRealTimers()
      await fixture.close()
    }
  })

  it('still aborts on parent cancellation while enhancement hangs', async () => {
    state.hangEnhancement = true
    const fixture = await setup({ rootRecall: 'reflect' })
    try {
      const parent = new AbortController()
      const pending = fixture.step('root', 'inspect release', parent.signal)
      // oxlint-disable-next-line no-await-in-loop -- flush the worker microtasks until the service waits on the enhancement signal
      for (let index = 0; index < 20; index++) await Promise.resolve()
      expect(state.enhancementSignalSeen).toBe(true)
      parent.abort()
      expect(await pending).toBeUndefined()
      expect(state.aborted).toBe(true)
    } finally {
      await fixture.close()
    }
  })

  it('deduplicates enhanced recall by resolved space and bounds optional verify', async () => {
    const remote = 'forge.example/Fork/Atlas'
    const project = 'atlas'
    const routeA: MemoryBinding = {
      target: { kind: 'workspace', node: 'alpha', workspace: 'atlas-a' },
      nodeId: 'alpha-id',
      root: '/work/a',
      registration: 'a-1',
    }
    const routeB: MemoryBinding = {
      target: { kind: 'workspace', node: 'alpha', workspace: 'atlas-b' },
      nodeId: 'alpha-id',
      root: '/work/b',
      registration: 'b-1',
    }
    const probes: string[] = []
    state.items = [item('atlas fact')]
    state.context = [contextItem('reflect', 'atlas synthesis')]
    const fixture = await setup(
      {
        childRecall: 'reflect',
        projects: [
          { node: 'alpha', path: '/work/a', project },
          { node: 'alpha', path: '/work/b', project },
        ],
      },
      {
        routes: [routeA, routeB],
        probe: (workspace) => {
          probes.push(workspace)
          return { directory: workspace, remote }
        },
      },
    )
    try {
      const delivered = await fixture.step('child', 'inspect atlas')
      expect(delivered).toContain('atlas fact')
      expect(delivered).toContain('atlas synthesis')
      expect(state.requests).toEqual([
        {
          space: 'project:atlas',
          request: {
            action: 'recall',
            automatic: true,
            query: 'inspect atlas',
            limit: 3,
            enhance: 'reflect',
          },
        },
      ])
      expect(state.contextChecks).toEqual(['atlas synthesis'])

      const context = state.lastContext
      if (context === undefined) throw new Error('expected service context')
      const optional = new AbortController()
      optional.abort()
      const probesBefore = probes.length
      await expect(context.verify(optional.signal)).rejects.toMatchObject({ code: 'cancelled' })
      expect(probes).toHaveLength(probesBefore)
      await expect(context.verify()).resolves.toBeUndefined()
      expect(probes).toHaveLength(probesBefore + 1)
      context.check()
    } finally {
      await fixture.close()
    }
  })
})
