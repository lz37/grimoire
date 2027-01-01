import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { executeContract } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import {
  catalogWithRepo,
  composedRuntime,
  contract,
  contextFor,
  ok,
} from './target-stages-fixture.js'

import type { Operation } from '#arcanist/tools/pipeline'

describe('production target authorization', () => {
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
      // oxlint-disable-next-line no-await-in-loop -- each denial re-registers the managed agent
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
      // oxlint-disable-next-line no-await-in-loop -- each denial re-registers the managed agent
      const denied = await run({ allow: [{ kind: 'workspace', workspace: 'repo' }] }, { target })
      expect(denied.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(denied.operation).not.toHaveBeenCalled()
    }

    const covered = await run({ allow: [{ kind: 'node', node: 'dev' }] }, { target: 'ws:repo' })
    expect(covered.produced.isError).toBeUndefined()
    for (const target of ['node:prod', 'ws:other', 'global', 'ws:unknown']) {
      // oxlint-disable-next-line no-await-in-loop -- each denial re-registers the managed agent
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
      // oxlint-disable-next-line no-await-in-loop -- each denial re-registers the managed agent
      const denied = await run({ allow: [{ kind: 'global' }] }, { target })
      expect(denied.produced.value, target).toMatchObject({ code: 'target_denied' })
      expect(denied.operation).not.toHaveBeenCalled()
    }
  })

  it('never reaches node, host MCP, wait, or global ports for denied calls', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('blocked', { permissions: { allow: [] } })
    const { call, calls } = composedRuntime(access)

    const denied: [string, object][] = [
      ['read', { target: 'node:alpha', path: '/abs/a' }],
      ['read', { target: 'global', path: 'AGENTS.md' }],
      ['write', { target: 'node:alpha', path: '/abs/a', content: 'x' }],
      ['shell', { target: 'node:alpha', workdir: '/', command: 'true', timeout_ms: 1000 }],
      ['shell', { target: 'node:alpha', workdir: '/', command: 'true' }],
      ['shell', { target: 'node:alpha', command: 'true' }],
      ['mcp_ls', { target: 'node:alpha' }],
      ['mcp_tool_call', { target: 'node:alpha', server: 's', tool: 't', timeout_ms: 1000 }],
      ['mcp_tool_call', { target: 'node:alpha', server: 's', tool: 't' }],
      ['mcp_tool_call', { target: 'global', server: 's', tool: 't', timeout_ms: 1000 }],
      ['mcp_tool_call', { target: 'global', server: 's', tool: 't' }],
      ['lsp_ls', { target: 'ws:repo', timeout_ms: 5000 }],
      ['lsp_ls', { target: 'ws:repo' }],
      ['ws_open', { target: 'node:alpha', path: '/abs' }],
      ['ws_close', { target: 'ws:repo', timeout_ms: 1000 }],
      ['ws_close', { target: 'ws:repo' }],
      ['ws_stat', { target: 'ws:repo' }],
      ['glob', { target: 'node:alpha', path: '/abs', pattern: '*' }],
      ['glob', { target: 'node:alpha', pattern: '*' }],
      ['glob', { target: 'ws:repo', pattern: '*' }],
      ['grep', { target: 'node:alpha', path: '/abs', pattern: 'x' }],
      ['grep', { target: 'node:alpha', pattern: 'x' }],
      ['job_kill', { target: 'node:alpha', id: 'j1' }],
      ['job_ls', { targets: ['node:alpha'] }],
      ['wait', { jobs: [{ target: 'node:alpha', id: 'j1' }] }],
    ]
    for (const [name, args] of denied) {
      // oxlint-disable-next-line no-await-in-loop -- each denied call is checked before the next
      const produced = await call(name, args, 'blocked')
      expect(produced.isError, name).toBe(true)
      expect(produced.value, name).toMatchObject({ code: 'target_denied' })
    }
    expect(calls).toMatchObject({
      rpc: [],
      requests: [],
      global: 0,
      hostMcp: 0,
      hostResults: 0,
      wait: 0,
    })

    const nodes = await call('node_ls', {}, 'blocked')
    expect(nodes.isError).toBeUndefined()
    expect(nodes.value).toMatchObject({ nodes: [], total: 0 })
    const workspaces = await call('ws_ls', {}, 'blocked')
    expect(workspaces.isError).toBeUndefined()
    expect(workspaces.value).toMatchObject({ workspaces: [], total: 0 })
    const getter = await call('get_default_target', {}, 'blocked')
    expect(getter).toMatchObject({ value: { target: null }, text: 'default target not set' })
    expect(calls).toMatchObject({
      rpc: [],
      requests: [],
      global: 0,
      hostMcp: 0,
      hostResults: 0,
      wait: 0,
    })
  })

  it('omits shell workdir and search paths so the node applies defaults on every target', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('agent', {
      permissions: {
        allow: [
          { kind: 'node', node: 'alpha' },
          { kind: 'workspace', workspace: 'repo' },
        ],
      },
    })
    const { call, calls } = composedRuntime(access)
    const opened = await call(
      'ws_open',
      { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' },
      'agent',
    )
    expect(opened.isError).toBeUndefined()

    // Shell dispatch subtracts preparation time from the command budget.
    using clock = vi.spyOn(performance, 'now')
    clock.mockReturnValue(0)
    for (const target of ['node:alpha', 'ws:repo']) {
      // oxlint-disable-next-line no-await-in-loop -- each target keeps its request order
      const shell = await call('shell', { target, command: 'true' }, 'agent')
      expect(shell.isError, target).toBeUndefined()
      // oxlint-disable-next-line no-await-in-loop -- each target keeps its request order
      const glob = await call('glob', { target, pattern: '*' }, 'agent')
      expect(glob.isError, target).toBeUndefined()
      // oxlint-disable-next-line no-await-in-loop -- each target keeps its request order
      const grep = await call('grep', { target, pattern: 'x' }, 'agent')
      expect(grep.isError, target).toBeUndefined()
    }

    expect(calls.requests.filter((entry) => entry.method === 'shell.run')).toEqual([
      {
        node: 'alpha',
        method: 'shell.run',
        params: { command: 'true', timeout_ms: 120_000, max_bytes: 51_200 },
      },
      {
        node: 'alpha',
        method: 'shell.run',
        params: { command: 'true', timeout_ms: 120_000, max_bytes: 51_200, workspace: 'repo' },
      },
    ])
    expect(calls.requests.filter((entry) => entry.method === 'search.glob')).toEqual([
      { node: 'alpha', method: 'search.glob', params: { pattern: '*' } },
      { node: 'alpha', method: 'search.glob', params: { pattern: '*', workspace: 'repo' } },
    ])
    expect(calls.requests.filter((entry) => entry.method === 'search.grep')).toEqual([
      { node: 'alpha', method: 'search.grep', params: { pattern: 'x' } },
      { node: 'alpha', method: 'search.grep', params: { pattern: 'x', workspace: 'repo' } },
    ])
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

  it('isolates stored results per Agent and rejects malformed result paths before transport', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('parent')
    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
      defaultTarget: { kind: 'node', node: 'beta' },
    })
    const { call, calls } = composedRuntime(store, { shellResultId: '3-1k' })

    const produced = await call('shell', { target: 'node:alpha', command: 'true' }, 'parent')
    expect(produced.isError).toBeUndefined()
    const path = produced.execution?.stored?.path
    if (path === undefined) throw new Error('stored result path missing')
    expect(path).toMatch(/^[0-9a-f]{32}$/u)
    expect(produced.execution?.stored).toEqual({
      target: 'result',
      path,
      selector: ['1-1'],
    })

    const requestsAfterProduce = calls.requests.length
    for (const invalid of [
      '',
      '   ',
      './',
      '8sv3k2mx',
      '0123456789abcdef0123456789abcde/',
      '0123456789ABCDEF0123456789ABCDEF',
      'result://0123456789abcdef0123456789abcdef',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each malformed path is rejected before the next
      const rejected = await call('read', { target: 'result', path: invalid }, 'parent')
      expect(rejected.value, invalid).toMatchObject({
        code: 'bad_frame',
        data: { reason: 'invalid_params', field: 'path' },
      })
    }
    expect(calls.requests).toHaveLength(requestsAfterProduce)

    const sibling = await call('read', { target: 'result', path }, 'child')
    expect(sibling.value).toEqual({
      code: 'gone',
      message: 'result unavailable',
      data: { reason: 'result_unavailable' },
    })
    const siblingList = await call('read', { target: 'result', path: '.' }, 'child')
    expect(siblingList.isError).toBeUndefined()
    expect(siblingList.value).toMatchObject({ results: [], total: 0 })
    expect(calls.requests).toHaveLength(requestsAfterProduce)
    expect(calls.hostResults).toBe(0)

    const parentRead = await call('read', { target: 'result', path }, 'parent')
    expect(parentRead.isError).toBeUndefined()
    expect(parentRead.text).toContain('1:stored output')
    expect(parentRead.text).toContain(
      `next: read { target: "result", path: ${JSON.stringify(path)}, selector: ["2-2"] }`,
    )
    const resultRequest = calls.requests.slice(requestsAfterProduce)
    expect(resultRequest).toEqual([
      {
        node: 'alpha',
        method: 'result.read',
        params: { id: '3-1k' },
      },
    ])
    expect((await call('get_default_target', {}, 'child')).value).toEqual({
      target: 'node:beta',
    })
    expect((await call('get_default_target', {}, 'parent')).value).toEqual({ target: null })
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

    const closed = await call('ws_close', { target: 'ws:repo' }, 'agent')
    expect(closed.isError).toBeUndefined()
    expect(calls.rpc).toEqual([
      'alpha:workspace.open',
      'alpha:mcp.start',
      'alpha:workspace.status',
      'alpha:workspace.close',
    ])
    expect(
      calls.requests.find((entry) => entry.method === 'workspace.close')?.params,
    ).toMatchObject({
      timeout_ms: 10_000,
    })

    await access.remove('agent')
    const denied = await call('ws_close', { target: 'ws:repo' }, 'agent')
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
