import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { getDefaultTarget, setDefaultTarget } from '#arcanist/operations/scope'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { createArcanist } from '#arcanist/runtime/compose'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { executeContract } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { ToolContract } from '#arcanist/contracts/types'
import type {
  GlobalStorePort,
  HostMcpPort,
  HostResultPort,
  NodeRegistryPort,
  RpcPort,
} from '#arcanist/ports/types'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { WaitSource } from '#arcanist/sources/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { ToolContext } from '#arcanist/tools/spec'

function contract(name: string): ToolContract {
  const found = CONTRACTS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`missing contract ${name}`)
  return found
}

const ok: Operation = async () => ({ value: { ok: true } })

function catalogWithRepo(): WorkspaceCatalog {
  const catalog = new WorkspaceCatalog()
  catalog.upsert('dev', 'node-1', { name: 'repo', path: '/repo' })
  catalog.upsert('prod', 'node-2', { name: 'other', path: '/other' })
  return catalog
}

/** One composed core whose transport and host ports record every call. */
function composedRuntime(
  access: MemoryAgentAccessStore,
  read?: (node: string, agent?: string) => Promise<string>,
) {
  const calls = {
    rpc: [] as string[],
    global: 0,
    hostMcp: 0,
    hostResults: 0,
    wait: 0,
  }
  const rpc: RpcPort = {
    async request<T>(
      node: string,
      method: string,
      _params: unknown,
      options?: { readonly agent?: string },
    ): Promise<T> {
      calls.rpc.push(`${node}:${method}`)
      if (method === 'workspace.list') {
        return {
          workspaces: [
            { name: 'repo', path: '/roots/alpha/repo', status: 'running', lsp: [], mcp: [] },
          ],
        } as T
      }
      if (method === 'workspace.open' || method === 'workspace.status') {
        return {
          name: 'repo',
          path: '/roots/alpha/repo',
          status: 'running',
          lsp: [],
          mcp: [],
        } as T
      }
      if (method === 'mcp.start') return { servers: [] } as T
      if (method === 'workspace.close') {
        return {
          name: 'repo',
          path: '/roots/alpha/repo',
          status: 'stopped',
          lifecycle: 'closing',
          holder_count: 0,
          lsp: [],
          mcp: [],
        } as T
      }
      if (method === 'fs.stat') return { kind: 'file' } as T
      if (method === 'fs.read') {
        return {
          path: 'file.txt',
          text: read ? await read(node, options?.agent) : '1:hello from proj',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        } as T
      }
      throw new Error(`unexpected rpc ${node} ${method}`)
    },
  }
  const nodes = ['alpha', 'beta'] as const
  const registry: NodeRegistryPort = {
    async list() {
      return nodes.map((name) => ({ name, online: true, nodeId: `${name}-id` }))
    },
    async info(name) {
      return nodes.includes(name as (typeof nodes)[number])
        ? { name, online: true, nodeId: `${name}-id` }
        : undefined
    },
    nodeId: (name) => (nodes.includes(name as (typeof nodes)[number]) ? `${name}-id` : undefined),
  }
  const global: GlobalStorePort = {
    async list() {
      calls.global += 1
      return []
    },
    async read() {
      calls.global += 1
      return { body: '', updatedAt: 0 }
    },
    async write() {
      calls.global += 1
      return { updatedAt: 0 }
    },
    async delete() {
      calls.global += 1
    },
  }
  const hostMcp: HostMcpPort = {
    async list() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async resources() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async resource() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async describe() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async reload() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async call() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
  }
  const hostResults: HostResultPort = {
    async list() {
      calls.hostResults += 1
      throw new Error('host results must not be reached')
    },
    async read() {
      calls.hostResults += 1
      throw new Error('host results must not be reached')
    },
  }
  const wait: WaitSource = {
    async settle() {
      calls.wait += 1
      return {
        jobs: [],
        subagents: [],
        pendingJobs: [],
        pendingSubagents: [],
        outcome: 'ready',
      }
    },
  }
  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    global,
    hostMcp,
    hostResults,
    image: {
      async read() {
        throw new Error('image reads are not part of this runtime')
      },
    },
    wait,
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const arcanist = createArcanist(ports)
  const specs = new Map(arcanist.toolSpecs.map((spec) => [spec.name, spec]))
  const call = (name: string, args: object, agentId: string) => {
    const spec = specs.get(name)
    if (spec === undefined) throw new Error(`missing spec ${name}`)
    return spec.execute(
      args,
      arcanist.contextFor({
        agentId,
        signal: new AbortController().signal,
        log: () => {},
      }),
    )
  }
  return { call, calls }
}

function contextFor(store: MemoryAgentAccessStore, agentId = 'child'): ToolContext {
  return makeContext({
    agentId,
    access: store.get(agentId),
    setDefaultTarget: (target) => store.setDefaultTarget(agentId, target),
  })
}

describe('production target stages', () => {
  it('uses the default workspace with its authorized node, and an explicit target replaces it', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const stages = createTargetStages(catalogWithRepo())
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    await executeContract(
      contract('read'),
      capture,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )

    expect(seen).toEqual([
      { kind: 'workspace', node: 'dev', workspace: 'repo' },
      { kind: 'node', node: 'other' },
    ])
  })

  it('requires a default and applies the contract kind restriction to it', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'global' },
    })
    const stages = createTargetStages(catalogWithRepo())

    const missing = await executeContract(
      contract('read'),
      ok,
      { path: '/tmp/a' },
      makeContext(),
      stages,
    )
    const wrongKind = await executeContract(
      contract('ws_open'),
      ok,
      { path: '/repo' },
      contextFor(store),
      stages,
    )

    expect(missing.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })
    expect(wrongKind.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'kind_not_allowed' },
    })
  })

  it('persists whole default replacement and omission clears it for later calls', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const set = contract('set_default_target')

    const replaced = await executeContract(
      set,
      setDefaultTarget,
      { target: 'ws:repo' },
      contextFor(store),
      stages,
    )
    expect(replaced.isError).toBeUndefined()
    expect(store.get('child')?.defaultTarget).toEqual({ kind: 'workspace', workspace: 'repo' })

    const cleared = await executeContract(set, setDefaultTarget, {}, contextFor(store), stages)
    expect(cleared.value).toMatchObject({ target: null })
    expect(store.get('child')?.defaultTarget).toBeUndefined()
  })

  it('does not change the default when the requested target is denied', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }], deny: [] },
      defaultTarget: { kind: 'node', node: 'dev' },
    })
    const stages = createTargetStages(catalogWithRepo())

    const produced = await executeContract(
      contract('set_default_target'),
      setDefaultTarget,
      { target: 'node:secret' },
      contextFor(store),
      stages,
    )

    expect(produced.value).toMatchObject({ code: 'target_denied' })
    expect(store.get('child')?.defaultTarget).toEqual({ kind: 'node', node: 'dev' })
  })

  it('fails closed for a missing record even for listing, getter, and clearing', async () => {
    const store = new MemoryAgentAccessStore()
    const stages = createTargetStages(catalogWithRepo())
    const operation = vi.fn(ok)
    const ctx = contextFor(store, 'missing')

    const listed = await executeContract(contract('node_ls'), operation, {}, ctx, stages)
    const readDefault = await executeContract(
      contract('get_default_target'),
      operation,
      {},
      ctx,
      stages,
    )
    const cleared = await executeContract(
      contract('set_default_target'),
      operation,
      {},
      ctx,
      stages,
    )

    for (const produced of [listed, readDefault, cleared]) {
      expect(produced.value).toMatchObject({
        code: 'target_denied',
        data: { reason: 'agent_record_missing' },
      })
    }
    expect(operation).not.toHaveBeenCalled()
  })

  it('returns the identical denial for an existing hidden workspace and after it disappears', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [{ kind: 'node', node: 'dev' }] },
    })
    const catalog = catalogWithRepo()
    catalog.upsert('dev', 'node-1', { name: 'secret', path: '/secret' })
    const stages = createTargetStages(catalog)
    const operation = vi.fn(ok)
    const input = { target: 'ws:secret', path: 'README' }

    const existing = await executeContract(
      contract('read'),
      operation,
      input,
      contextFor(store),
      stages,
    )
    catalog.remove('dev', 'secret')
    const missing = await executeContract(
      contract('read'),
      operation,
      input,
      contextFor(store),
      stages,
    )

    expect(missing).toEqual(existing)
    expect(missing.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'ws:secret' },
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('reports an allowed nonexistent workspace only after authorization', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())

    const produced = await executeContract(
      contract('read'),
      ok,
      { target: 'ws:missing', path: 'README' },
      contextFor(store),
      stages,
    )

    expect(produced.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'workspace_unknown' },
    })
  })

  it('reads the saved default as a structured value and text at every state', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const getter = contract('get_default_target')
    const setter = contract('set_default_target')
    const read = () => executeContract(getter, getDefaultTarget, {}, contextFor(store), stages)

    const initial = await read()
    expect(initial.isError).toBeUndefined()
    expect(initial.value).toEqual({ target: null })
    expect(initial.text).toBe('default target not set')

    const explicitWithoutDefault = await executeContract(
      contract('read'),
      ok,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )
    expect(explicitWithoutDefault.isError).toBeUndefined()
    expect(await read()).toMatchObject({
      value: { target: null },
      text: 'default target not set',
    })

    for (const target of ['global', 'node:dev', 'ws:repo']) {
      const set = await executeContract(
        setter,
        setDefaultTarget,
        { target },
        contextFor(store),
        stages,
      )
      expect(set.isError).toBeUndefined()
      expect(await read()).toMatchObject({
        value: { target },
        text: `default target: ${target}`,
      })
    }

    const seen: unknown[] = []
    const capture: Operation = async (_args, opCtx) => {
      seen.push(opCtx.target)
      return { value: { ok: true } }
    }
    const explicit = await executeContract(
      contract('read'),
      capture,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )
    expect(explicit.isError).toBeUndefined()
    expect(seen).toEqual([{ kind: 'node', node: 'other' }])
    expect(await read()).toMatchObject({ value: { target: 'ws:repo' } })

    const cleared = await executeContract(setter, setDefaultTarget, {}, contextFor(store), stages)
    expect(cleared.value).toEqual({ target: null })
    expect(await read()).toMatchObject({
      value: { target: null },
      text: 'default target not set',
    })
    expect(store.get('child')).toEqual({ permissions: { deny: [] } })
  })

  it('keeps each Agent default independent and refuses a denied replacement', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('parent')
    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }] },
      defaultTarget: { kind: 'node', node: 'dev' },
    })
    await store.registerManaged('bare', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const getter = contract('get_default_target')
    const setter = contract('set_default_target')
    const parent = () => contextFor(store, 'parent')
    const child = () => contextFor(store, 'child')
    const bare = () => contextFor(store, 'bare')

    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })
    const denied = await executeContract(
      setter,
      setDefaultTarget,
      { target: 'node:secret' },
      child(),
      stages,
    )
    expect(denied.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'node:secret' },
    })
    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })

    expect((await executeContract(getter, getDefaultTarget, {}, parent(), stages)).value).toEqual({
      target: null,
    })
    await executeContract(setter, setDefaultTarget, { target: 'ws:repo' }, parent(), stages)
    expect((await executeContract(getter, getDefaultTarget, {}, parent(), stages)).value).toEqual({
      target: 'ws:repo',
    })
    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })
    expect((await executeContract(getter, getDefaultTarget, {}, bare(), stages)).value).toEqual({
      target: null,
    })

    const operation = vi.fn(ok)
    const missing = await executeContract(
      contract('read'),
      operation,
      { path: 'README' },
      bare(),
      stages,
    )
    expect(missing.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('keeps the saved address across a close, rebind, and permission narrowing', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const catalog = new WorkspaceCatalog()
    catalog.upsert('dev', 'id-dev', { name: 'repo', path: '/dev/repo' })
    const stages = createTargetStages(catalog)
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    catalog.remove('dev', 'repo')
    catalog.upsert('prod', 'id-prod', { name: 'repo', path: '/prod/repo' })
    expect(
      (
        await executeContract(
          contract('get_default_target'),
          getDefaultTarget,
          {},
          contextFor(store),
          stages,
        )
      ).value,
    ).toEqual({ target: 'ws:repo' })
    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    expect(seen).toEqual([
      { kind: 'workspace', node: 'dev', workspace: 'repo' },
      { kind: 'workspace', node: 'prod', workspace: 'repo' },
    ])

    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const denied = await executeContract(
      contract('read'),
      capture,
      { path: 'README' },
      contextFor(store),
      stages,
    )
    expect(denied.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'ws:repo' },
    })
    expect(
      (
        await executeContract(
          contract('get_default_target'),
          getDefaultTarget,
          {},
          contextFor(store),
          stages,
        )
      ).value,
    ).toEqual({ target: 'ws:repo' })
  })

  it('reads a stored address without resolving it or consulting a node', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'closed' },
    })
    const catalog = new WorkspaceCatalog()
    const locate = vi.spyOn(catalog, 'locate')
    const list = vi.spyOn(catalog, 'list')
    const setDefault = vi.fn((target) => store.setDefaultTarget('child', target))
    const ctx = { ...contextFor(store), setDefaultTarget: setDefault }
    const stages = createTargetStages(catalog)

    const produced = await executeContract(
      contract('get_default_target'),
      getDefaultTarget,
      {},
      ctx,
      stages,
    )

    expect(produced).toMatchObject({
      value: { target: 'ws:closed' },
      text: 'default target: ws:closed',
    })
    expect(locate).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(setDefault).not.toHaveBeenCalled()
    expect(store.get('child')).toEqual({
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'closed' },
    })
  })

  it('rejects every undeclared getter argument before the operation runs', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('root')
    const stages = createTargetStages(catalogWithRepo())
    const ctx = contextFor(store, 'root')

    for (const args of [
      { target: 'node:dev' },
      { agent_id: 'other' },
      { selector: ['1'] },
      { timeout: 1000 },
    ]) {
      const produced = await executeContract(
        contract('get_default_target'),
        getDefaultTarget,
        args,
        ctx,
        stages,
      )
      expect(produced.value).toMatchObject({
        code: 'bad_frame',
        data: {
          reason: 'invalid_arguments',
          field: Object.keys(args)[0],
          problem: 'unknown_property',
        },
      })
    }
    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
  })

  it('enforces narrowing, deny-first, and global independence through the stages', async () => {
    const store = new MemoryAgentAccessStore()
    const stages = createTargetStages(catalogWithRepo())

    const run = async (
      permissions: Parameters<MemoryAgentAccessStore['registerManaged']>[1]['permissions'],
      args: Record<string, string>,
    ) => {
      await store.registerManaged('child', { permissions })
      const operation = vi.fn(ok)
      const produced = await executeContract(
        contract('read'),
        operation,
        { path: 'README', ...args },
        contextFor(store),
        stages,
      )
      return { produced, operation }
    }

    const unrestricted = await run({ deny: [] }, { target: 'node:dev' })
    expect(unrestricted.produced.isError).toBeUndefined()
    expect(unrestricted.operation).toHaveBeenCalledOnce()

    for (const target of ['global', 'node:dev', 'ws:repo']) {
      const empty = await run({ allow: [] }, { target })
      expect(empty.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(empty.operation).not.toHaveBeenCalled()
    }

    const workspaceOnly = await run(
      { allow: [{ kind: 'workspace', workspace: 'repo' }] },
      { target: 'ws:repo' },
    )
    expect(workspaceOnly.produced.isError).toBeUndefined()
    for (const target of ['node:dev', 'global']) {
      const denied = await run({ allow: [{ kind: 'workspace', workspace: 'repo' }] }, { target })
      expect(denied.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(denied.operation).not.toHaveBeenCalled()
    }

    const covered = await run({ allow: [{ kind: 'node', node: 'dev' }] }, { target: 'ws:repo' })
    expect(covered.produced.isError).toBeUndefined()
    for (const target of ['node:prod', 'ws:other', 'global', 'ws:unknown']) {
      const denied = await run({ allow: [{ kind: 'node', node: 'dev' }] }, { target })
      expect(denied.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(denied.operation).not.toHaveBeenCalled()
    }

    const denyWins = await run(
      {
        allow: [{ kind: 'node', node: 'dev' }],
        deny: [{ kind: 'workspace', workspace: 'repo' }],
      },
      { target: 'ws:repo' },
    )
    expect(denyWins.produced.value).toMatchObject({ code: 'target_denied' })
    expect(denyWins.operation).not.toHaveBeenCalled()

    const globalOnly = await run({ allow: [{ kind: 'global' }] }, { target: 'global' })
    expect(globalOnly.produced.isError).toBeUndefined()
    for (const target of ['node:dev', 'ws:repo']) {
      const denied = await run({ allow: [{ kind: 'global' }] }, { target })
      expect(denied.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(denied.operation).not.toHaveBeenCalled()
    }
  })

  it('never reaches node, host MCP, result, wait, or global ports for denied calls', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('blocked', { permissions: { allow: [] } })
    const { call, calls } = composedRuntime(access)

    const denied: [string, object][] = [
      ['read', { target: 'node:alpha', path: '/abs/a' }],
      ['read', { target: 'global', path: 'AGENTS.md' }],
      ['write', { target: 'node:alpha', path: '/abs/a', content: 'x' }],
      ['shell', { target: 'node:alpha', workdir: '/', command: 'true', timeout: 1000 }],
      ['mcp_ls', { target: 'node:alpha' }],
      ['mcp_tool_call', { target: 'node:alpha', server: 's', tool: 't', timeout: 1000 }],
      ['mcp_tool_call', { target: 'global', server: 's', tool: 't', timeout: 1000 }],
      ['lsp_ls', { target: 'ws:repo', timeout: 5 }],
      ['ws_open', { target: 'node:alpha', path: '/abs' }],
      ['ws_close', { target: 'ws:repo', timeout: 1000 }],
      ['ws_stat', { target: 'ws:repo' }],
      ['job_kill', { target: 'node:alpha', id: 'j1' }],
      ['job_ls', { targets: ['node:alpha'] }],
      ['result_read', { target: 'node:alpha', id: '1-1' }],
      ['result_read', { target: 'global', id: '1-1' }],
      ['wait', { jobs: [{ target: 'node:alpha', id: 'j1' }] }],
    ]
    for (const [name, args] of denied) {
      const produced = await call(name, args, 'blocked')
      expect(produced.isError, name).toBe(true)
      expect(produced.value, name).toMatchObject({ code: 'target_denied' })
    }
    expect(calls).toEqual({ rpc: [], global: 0, hostMcp: 0, hostResults: 0, wait: 0 })

    const nodes = await call('node_ls', {}, 'blocked')
    expect(nodes.isError).toBeUndefined()
    expect(nodes.value).toMatchObject({ nodes: [], total: 0 })
    const workspaces = await call('ws_ls', {}, 'blocked')
    expect(workspaces.isError).toBeUndefined()
    expect(workspaces.value).toMatchObject({ workspaces: [], total: 0 })
    const getter = await call('get_default_target', {}, 'blocked')
    expect(getter).toMatchObject({ value: { target: null }, text: 'default target not set' })
    expect(calls).toEqual({ rpc: [], global: 0, hostMcp: 0, hostResults: 0, wait: 0 })
  })

  it('authorizes adjacent calls from the current record and isolates concurrent children', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('agent', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const { call, calls } = composedRuntime(access)

    const allowed = await call('read', { target: 'node:alpha', path: '/abs/a' }, 'agent')
    expect(allowed.isError).toBeUndefined()
    expect(allowed.text).toContain('hello from proj')
    expect(calls.rpc).toEqual(['alpha:fs.stat', 'alpha:fs.read'])

    const denied = await call('read', { target: 'node:beta', path: '/abs/a' }, 'agent')
    expect(denied.value).toMatchObject({ code: 'target_denied' })

    await access.remove('agent')
    const removed = await call('read', { target: 'node:alpha', path: '/abs/a' }, 'agent')
    expect(removed.value).toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })
    expect(calls.rpc).toHaveLength(2)

    await access.registerManaged('agent', {
      permissions: { allow: [{ kind: 'node', node: 'beta' }] },
    })
    expect(
      (await call('read', { target: 'node:alpha', path: '/abs/a' }, 'agent')).value,
    ).toMatchObject({ code: 'target_denied' })
    expect(
      (await call('read', { target: 'node:beta', path: '/abs/a' }, 'agent')).isError,
    ).toBeUndefined()
    expect(calls.rpc).toEqual(['alpha:fs.stat', 'alpha:fs.read', 'beta:fs.stat', 'beta:fs.read'])

    await access.registerManaged('parent', {
      permissions: {
        allow: [
          { kind: 'node', node: 'alpha' },
          { kind: 'node', node: 'beta' },
        ],
      },
    })
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    await call('ws_ls', { target: 'node:alpha' }, 'parent')
    calls.rpc.length = 0

    const [childAllowed, childDenied] = await Promise.all([
      call('read', { target: 'ws:repo', path: 'file.txt' }, 'child'),
      call('read', { target: 'node:beta', path: '/abs/a' }, 'child'),
    ])
    expect(childAllowed.isError).toBeUndefined()
    expect(childDenied.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'node:beta' },
    })
    const parentRead = await call('read', { target: 'node:beta', path: '/abs/a' }, 'parent')
    expect(parentRead.isError).toBeUndefined()
    expect(calls.rpc).toEqual(['alpha:fs.stat', 'alpha:fs.read', 'beta:fs.stat', 'beta:fs.read'])
    expect((await call('get_default_target', {}, 'child')).value).toEqual({
      target: 'ws:repo',
    })
    expect((await call('get_default_target', {}, 'parent')).value).toEqual({ target: null })
  })

  it('keeps the original caller for an admitted read while later calls see revocation', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('parent')
    const alpha = { kind: 'node', node: 'alpha' } as const
    await store.registerManaged('child', { permissions: { allow: [alpha] } })
    const admitted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const requests: string[] = []
    const { call, calls } = composedRuntime(store, async (node, agent) => {
      requests.push(`${agent}:${node}`)
      if (node === 'alpha') {
        admitted.resolve()
        return release.promise
      }
      return '1:beta'
    })
    await call('set_default_target', { target: 'node:alpha' }, 'parent')
    const pending = call('read', { path: '/a' }, 'parent')
    await admitted.promise
    await call('set_default_target', { target: 'node:beta' }, 'parent')
    const later = await call('read', { path: '/b' }, 'parent')
    expect(later.text).toBe('1:beta')
    await store.remove('parent')
    expect(
      (await call('read', { target: 'node:alpha', path: '/a' }, 'parent')).value,
    ).toMatchObject({ code: 'target_denied' })
    expect((await call('read', { target: 'node:beta', path: '/b' }, 'child')).value).toMatchObject({
      code: 'target_denied',
    })
    release.resolve('1:alpha')
    expect((await pending).text).toBe('1:alpha')
    expect(later.text).toBe('1:beta')
    expect(requests).toEqual(['parent:alpha', 'parent:beta'])
    expect(calls.rpc).toEqual(['alpha:fs.stat', 'alpha:fs.read', 'beta:fs.stat', 'beta:fs.read'])
  })

  it('counts every allowed lifecycle request and none for a denied close', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('agent', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const { call, calls } = composedRuntime(access)

    const opened = await call(
      'ws_open',
      { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' },
      'agent',
    )
    expect(opened.isError).toBeUndefined()
    expect(opened.value).toMatchObject({ target: 'ws:repo', node: 'alpha', name: 'repo' })

    const closed = await call('ws_close', { target: 'ws:repo', timeout: 1000 }, 'agent')
    expect(closed.isError).toBeUndefined()
    expect(calls.rpc).toEqual([
      'alpha:workspace.open',
      'alpha:mcp.start',
      'alpha:workspace.status',
      'alpha:workspace.close',
    ])

    await access.remove('agent')
    const denied = await call('ws_close', { target: 'ws:repo', timeout: 1000 }, 'agent')
    expect(denied.value).toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })
    expect(calls.rpc).toHaveLength(4)
  })

  it('leaves array-item targets to the operation instead of inventing a call target', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('child')
    const stages = createTargetStages(catalogWithRepo())
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    // No default target exists, so a declaration treated as the call target
    // would fail resolution before either operation could authorize its items.
    await executeContract(
      contract('wait'),
      capture,
      { jobs: [{ id: 'j1', target: 'node:dev' }] },
      contextFor(store),
      stages,
    )
    await executeContract(
      contract('job_ls'),
      capture,
      { targets: ['ws:repo'] },
      contextFor(store),
      stages,
    )

    expect(seen).toEqual([undefined, undefined])
  })
})
