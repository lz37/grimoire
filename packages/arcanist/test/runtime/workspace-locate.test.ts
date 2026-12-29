import { METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_OPEN, SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { MirroringRpc } from '#arcanist/runtime/rpc'

import type { WorkspaceInfo } from 'sigil'

import type { NodeRegistryPort, RpcPort } from '#arcanist/ports/types'
import type { CallContext } from '#arcanist/tools/spec'

function ws(name: string, path = `/srv/${name}`): { name: string; path: string } {
  return { name, path }
}

function workspaceInfo(node: string, name = 'repo'): WorkspaceInfo {
  return {
    name,
    path: `/srv/${node}/${name}`,
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
    environment: { source: 'native', direnv: false, status: 'skipped' },
  }
}

interface SentRequest {
  readonly node: string
  readonly method: string
  readonly params: unknown
  readonly options: {
    readonly agent?: string
    readonly deadlineMs?: number
    readonly signal?: AbortSignal
  }
}

/** The answer a successful close gives: the registration that stopped admitting. */
function closedInfo(node: string, name = 'repo'): WorkspaceInfo {
  return { ...workspaceInfo(node, name), lifecycle: 'closing', holder_count: 0 }
}

function openBinding(
  catalog: WorkspaceCatalog,
  chains: NodeChains,
  open: (node: string) => WorkspaceInfo | Promise<WorkspaceInfo>,
  close: (node: string) => WorkspaceInfo | Promise<WorkspaceInfo> = (node) => closedInfo(node),
  agentId = 'agent',
) {
  const requests: SentRequest[] = []
  const inner: RpcPort = {
    request: vi.fn(
      async (
        node: string,
        method: string,
        params: unknown,
        options?: {
          readonly agent?: string
          readonly deadlineMs?: number
          readonly signal?: AbortSignal
        },
      ) => {
        requests.push({ node, method, params, options: options ?? {} })
        return method === METHOD_WORKSPACE_OPEN ? await open(node) : await close(node)
      },
    ) as unknown as RpcPort['request'],
  }
  const registry: NodeRegistryPort = {
    list: async () => [],
    info: async () => undefined,
    nodeId: (node) => `id-${node}`,
  }
  const call: CallContext = {
    agentId,
    signal: new AbortController().signal,
    deadlineMs: 1000,
    log: () => {},
  }
  const rpc = new MirroringRpc(inner, catalog, call, (node) => `id-${node}`)
  return { bindings: new Bindings(registry, catalog, rpc, chains), requests }
}

describe('WorkspaceCatalog.locate', () => {
  it('reports a name no node remembers as unknown', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-d', [ws('proj')])

    expect(catalog.locate('missing')).toEqual({ kind: 'unknown' })
    expect(new WorkspaceCatalog().locate('proj')).toEqual({ kind: 'unknown' })
  })

  it('resolves a globally unique name to its node and root', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-d', [ws('proj', '/srv/proj')])

    expect(catalog.locate('proj')).toEqual({
      kind: 'unique',
      node: 'dev',
      path: '/srv/proj',
      nodeId: 'node-d',
    })
  })

  it('does not route a completion through a replaced or ambiguous binding', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'first', [ws('proj')])
    expect(catalog.locate('proj', 'first').kind).toBe('unique')
    catalog.replace('dev', 'second', [ws('proj')])
    expect(catalog.locate('proj', 'first')).toEqual({ kind: 'unknown' })
    catalog.replace('other', 'third', [ws('proj')])
    expect(catalog.locate('proj', 'second').kind).toBe('ambiguous')
  })

  it('keeps an offline binding visible, because the mirror is not a liveness view', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('offline-node', 'node-o', [ws('proj')])

    expect(catalog.locate('proj')).toEqual({
      kind: 'unique',
      node: 'offline-node',
      path: '/srv/proj',
      nodeId: 'node-o',
    })
  })

  it('reports every node when one name is mirrored twice, in node order', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('omega', 'node-w', [ws('dup')])
    catalog.replace('alpha', 'node-a', [ws('dup')])
    catalog.replace('beta', 'node-b', [ws('other')])

    expect(catalog.locate('dup')).toEqual({ kind: 'ambiguous', nodes: ['alpha', 'omega'] })
  })

  it('follows removal and replacement back to a single binding', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj')])
    catalog.replace('beta', 'node-b', [ws('proj', '/srv/other/proj')])

    catalog.remove('alpha', 'proj')
    expect(catalog.locate('proj')).toEqual({
      kind: 'unique',
      node: 'beta',
      path: '/srv/other/proj',
      nodeId: 'node-b',
    })

    catalog.clearNode('beta')
    expect(catalog.locate('proj')).toEqual({ kind: 'unknown' })
  })
})

describe('Bindings.locate', () => {
  it('delegates to the same synchronous mirror lookup', () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('dev', 'node-d', ws('proj'))

    const registry = {
      list: async () => [],
      info: async () => undefined,
      nodeId: () => undefined,
    } as unknown as NodeRegistryPort
    const rpc = { request: async () => ({}) } as unknown as RpcPort
    const bindings = new Bindings(registry, catalog, rpc, new NodeChains())

    expect(bindings.locate('proj')).toEqual({
      kind: 'unique',
      node: 'dev',
      path: '/srv/proj',
      nodeId: 'node-d',
    })
    expect(bindings.locate('missing')).toEqual({ kind: 'unknown' })
  })
})

describe('Bindings.bind global names', () => {
  it('refuses an explicit name remembered on an offline node before any RPC', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('alpha', 'id-alpha', ws('repo'))
    const { bindings, requests } = openBinding(catalog, new NodeChains(), workspaceInfo)

    await expect(
      bindings.bind('beta', '/srv/beta/repo', 'repo', { enforceUniqueName: true }),
    ).rejects.toMatchObject({
      code: 'ws_name_taken',
      data: { name: 'repo' },
    })
    expect(requests).toEqual([])
  })

  it('defaults an explicit open to node-local names unless uniqueness is asked for', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('alpha', 'id-alpha', ws('repo'))
    const { bindings } = openBinding(catalog, new NodeChains(), (node) => workspaceInfo(node))

    await expect(bindings.bind('beta', '/srv/beta/repo', 'repo')).resolves.toMatchObject({
      node: 'beta',
      name: 'repo',
    })
    expect(catalog.locate('repo')).toEqual({ kind: 'ambiguous', nodes: ['alpha', 'beta'] })
  })

  it('lets the owning node report its local path conflict and structured data', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('dev', 'id-dev', ws('repo'))
    const { bindings, requests } = openBinding(catalog, new NodeChains(), () => {
      throw new SigilError('ws_path_taken', 'workspace path is already open', {
        data: { reason: 'same_path', existing: 'repo' },
      })
    })

    await expect(
      bindings.bind('dev', '/srv/repo', 'repo', { enforceUniqueName: true }),
    ).rejects.toMatchObject({
      code: 'ws_path_taken',
      data: { reason: 'same_path', existing: 'repo' },
    })
    expect(requests).toMatchObject([
      {
        node: 'dev',
        method: METHOD_WORKSPACE_OPEN,
        params: { path: '/srv/repo', name: 'repo' },
        options: { agent: 'agent' },
      },
    ])
  })

  it('closes a node-derived name that collides with another node', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('alpha', 'id-alpha', ws('repo'))
    const { bindings, requests } = openBinding(catalog, new NodeChains(), (node) =>
      workspaceInfo(node),
    )

    await expect(
      bindings.bind('beta', '/srv/beta/repo', undefined, { enforceUniqueName: true }),
    ).rejects.toMatchObject({
      code: 'ws_name_taken',
      data: { name: 'repo' },
    })
    expect(requests).toMatchObject([
      {
        node: 'beta',
        method: METHOD_WORKSPACE_OPEN,
        params: { path: '/srv/beta/repo' },
        options: { agent: 'agent' },
      },
      {
        node: 'beta',
        method: METHOD_WORKSPACE_CLOSE,
        params: { name: 'repo', timeout_ms: 30_000 },
        options: { agent: 'agent', deadlineMs: 35_000 },
      },
    ])
    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'alpha',
      path: '/srv/repo',
      nodeId: 'id-alpha',
    })
  })

  it('serializes cross-node opens so only one request can claim a name', async () => {
    const catalog = new WorkspaceCatalog()
    const chains = new NodeChains()
    const gate = Promise.withResolvers<void>()
    let opened = 0
    const open = async (node: string): Promise<WorkspaceInfo> => {
      opened += 1
      if (opened === 1) await gate.promise
      return workspaceInfo(node)
    }
    const first = openBinding(catalog, chains, open)
    const second = openBinding(catalog, chains, open)

    const firstCall = first.bindings.bind('alpha', '/srv/alpha/repo', 'repo', {
      enforceUniqueName: true,
    })
    const secondCall = second.bindings.bind('beta', '/srv/beta/repo', 'repo', {
      enforceUniqueName: true,
    })
    await vi.waitFor(() => {
      expect(first.requests).toHaveLength(1)
    })
    expect(second.requests).toEqual([])
    gate.resolve()

    await expect(firstCall).resolves.toMatchObject({ node: 'alpha', name: 'repo' })
    await expect(secondCall).rejects.toMatchObject({ code: 'ws_name_taken' })
    expect(opened).toBe(1)
    expect(second.requests).toEqual([])
  })

  it('lets a flat close finish before another node reuses its name', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'id-alpha', [ws('repo', '/srv/alpha/repo')])
    const chains = new NodeChains()
    const gate = Promise.withResolvers<void>()
    const first = openBinding(
      catalog,
      chains,
      async (node) => workspaceInfo(node),
      async () => {
        await gate.promise
        return closedInfo('alpha')
      },
    )
    const second = openBinding(catalog, chains, async (node) => workspaceInfo(node))

    const closeCall = first.bindings.unbind('alpha', 'repo', {
      timeoutMs: 1000,
      coordinateOpen: true,
    })
    await vi.waitFor(() => {
      expect(first.requests).toMatchObject([
        {
          node: 'alpha',
          method: METHOD_WORKSPACE_CLOSE,
          params: { name: 'repo', timeout_ms: 1000 },
          options: { agent: 'agent', deadlineMs: 6000 },
        },
      ])
    })
    const openCall = second.bindings.bind('beta', '/srv/beta/repo', 'repo', {
      enforceUniqueName: true,
    })
    expect(second.requests).toEqual([])

    gate.resolve()
    await closeCall
    await expect(openCall).resolves.toMatchObject({ node: 'beta', name: 'repo' })
    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'beta',
      path: '/srv/beta/repo',
      nodeId: 'id-beta',
    })
  })
})

describe('workspace lease identity', () => {
  it('files each open and close under its own call Agent', async () => {
    const catalog = new WorkspaceCatalog()
    const chains = new NodeChains()
    const first = openBinding(catalog, chains, workspaceInfo, closedInfo, 'agent-a')
    const second = openBinding(catalog, chains, workspaceInfo, closedInfo, 'agent-b')

    await first.bindings.bind('alpha', '/srv/alpha/repo', 'repo')
    await second.bindings.bind('beta', '/srv/beta/repo', 'repo')
    await first.bindings.unbind('alpha', 'repo', { timeoutMs: 30 })

    // Distinct Agents hold distinct leases: one Agent's close never names the
    // other, and both requests carry the identity the call already had.
    expect(first.requests.map((request) => request.options.agent)).toEqual(['agent-a', 'agent-a'])
    expect(second.requests.map((request) => request.options.agent)).toEqual(['agent-b'])
  })

  it('sends no agent for a call outside any Agent, leaving the shared holder', async () => {
    const catalog = new WorkspaceCatalog()
    const { bindings, requests } = openBinding(
      catalog,
      new NodeChains(),
      workspaceInfo,
      closedInfo,
      'unknown',
    )

    await bindings.bind('dev', '/srv/dev/repo', 'repo')
    await bindings.unbind('dev', 'repo', { timeoutMs: 500 })

    // Absent, not a literal: the node's shared `anonymous` holder is what an
    // agentless call must use, and `unknown` is a host sentinel, not an Agent.
    expect(requests).toHaveLength(2)
    for (const request of requests) expect(request.options.agent).toBeUndefined()
  })

  it('forwards the caller close budget as a native wait and outlives it', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'id-dev', [ws('repo')])
    const { bindings, requests } = openBinding(catalog, new NodeChains(), workspaceInfo, closedInfo)

    await bindings.unbind('dev', 'repo', { timeoutMs: 250 })

    expect(requests).toMatchObject([
      {
        node: 'dev',
        method: METHOD_WORKSPACE_CLOSE,
        params: { name: 'repo', timeout_ms: 250 },
        options: { agent: 'agent', deadlineMs: 5250 },
      },
    ])
    // The caller's own cancellation travels with the close: the node stops
    // waiting (its cleanup continues) when the call is cancelled.
    expect(requests[0]?.options.signal).toBeInstanceOf(AbortSignal)
  })

  it('keeps the workspace mirrored while the node refuses or times out', async () => {
    const failures: Array<{ code: string; reason: string }> = [
      { code: 'precondition_failed', reason: 'ws_in_use' },
      { code: 'timeout', reason: 'ws_close_in_progress' },
      { code: 'upstream_error', reason: 'workspace_close_failed' },
    ]
    for (const failure of failures) {
      const catalog = new WorkspaceCatalog()
      catalog.replace('dev', 'id-dev', [ws('repo')])
      const refused = openBinding(catalog, new NodeChains(), workspaceInfo, () => {
        throw new SigilError(failure.code as never, 'close did not settle', {
          data: { reason: failure.reason },
        })
      })

      await expect(
        refused.bindings.unbind('dev', 'repo', { timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: failure.code, data: { reason: failure.reason } })
      // The registration is still the node's answer until a close confirms:
      // a closing or refused workspace stays visible and retryable.
      expect(catalog.locate('repo')).toEqual({
        kind: 'unique',
        node: 'dev',
        path: '/srv/repo',
        nodeId: 'id-dev',
      })
    }
  })

  it('drops the mirrored binding only after a confirmed close', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'id-dev', [ws('repo')])
    const { bindings } = openBinding(catalog, new NodeChains(), workspaceInfo, closedInfo)

    await expect(bindings.unbind('dev', 'repo', { timeoutMs: 1000 })).resolves.toMatchObject({
      node: 'dev',
      lifecycle: 'closing',
      holderCount: 0,
    })
    expect(catalog.locate('repo')).toEqual({ kind: 'unknown' })
  })
})
