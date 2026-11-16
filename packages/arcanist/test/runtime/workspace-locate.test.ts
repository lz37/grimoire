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
    lsp: [],
    mcp: [],
    environment: { direnv: false, status: 'skipped' },
  }
}

function openBinding(
  catalog: WorkspaceCatalog,
  chains: NodeChains,
  open: (node: string) => WorkspaceInfo | Promise<WorkspaceInfo>,
  close: (node: string) => unknown = () => ({}),
) {
  const requests: Array<{ node: string; method: string; params: unknown }> = []
  const inner: RpcPort = {
    request: vi.fn(async (node: string, method: string, params: unknown) => {
      requests.push({ node, method, params })
      return method === METHOD_WORKSPACE_OPEN ? await open(node) : await close(node)
    }) as unknown as RpcPort['request'],
  }
  const registry: NodeRegistryPort = {
    list: async () => [],
    info: async () => undefined,
    nodeId: (node) => `id-${node}`,
  }
  const call: CallContext = {
    agentId: 'agent',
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
    })
  })

  it('keeps an offline binding visible, because the mirror is not a liveness view', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('offline-node', 'node-o', [ws('proj')])

    expect(catalog.locate('proj')).toEqual({
      kind: 'unique',
      node: 'offline-node',
      path: '/srv/proj',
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

    expect(bindings.locate('proj')).toEqual({ kind: 'unique', node: 'dev', path: '/srv/proj' })
    expect(bindings.locate('missing')).toEqual({ kind: 'unknown' })
  })
})

describe('Bindings.bind global names', () => {
  it('refuses an explicit name remembered on an offline node before any RPC', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('alpha', 'id-alpha', ws('repo'))
    const { bindings, requests } = openBinding(catalog, new NodeChains(), workspaceInfo)

    await expect(bindings.bind('beta', '/srv/beta/repo', 'repo', true)).rejects.toMatchObject({
      code: 'ws_name_taken',
      data: { name: 'repo' },
    })
    expect(requests).toEqual([])
  })

  it('keeps legacy grouped opens on node-local names until the P10 switch', async () => {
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

    await expect(bindings.bind('dev', '/srv/repo', 'repo', true)).rejects.toMatchObject({
      code: 'ws_path_taken',
      data: { reason: 'same_path', existing: 'repo' },
    })
    expect(requests).toEqual([
      {
        node: 'dev',
        method: METHOD_WORKSPACE_OPEN,
        params: { path: '/srv/repo', name: 'repo' },
      },
    ])
  })

  it('closes a node-derived name that collides with another node', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.upsert('alpha', 'id-alpha', ws('repo'))
    const { bindings, requests } = openBinding(catalog, new NodeChains(), (node) =>
      workspaceInfo(node),
    )

    await expect(bindings.bind('beta', '/srv/beta/repo', undefined, true)).rejects.toMatchObject({
      code: 'ws_name_taken',
      data: { name: 'repo' },
    })
    expect(requests).toEqual([
      {
        node: 'beta',
        method: METHOD_WORKSPACE_OPEN,
        params: { path: '/srv/beta/repo' },
      },
      { node: 'beta', method: METHOD_WORKSPACE_CLOSE, params: { name: 'repo' } },
    ])
    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'alpha',
      path: '/srv/repo',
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

    const firstCall = first.bindings.bind('alpha', '/srv/alpha/repo', 'repo', true)
    const secondCall = second.bindings.bind('beta', '/srv/beta/repo', 'repo', true)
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
        return {}
      },
    )
    const second = openBinding(catalog, chains, async (node) => workspaceInfo(node))

    const closeCall = first.bindings.unbind('alpha', 'repo', true)
    await vi.waitFor(() => {
      expect(first.requests).toEqual([
        { node: 'alpha', method: METHOD_WORKSPACE_CLOSE, params: { name: 'repo' } },
      ])
    })
    const openCall = second.bindings.bind('beta', '/srv/beta/repo', 'repo', true)
    expect(second.requests).toEqual([])

    gate.resolve()
    await closeCall
    await expect(openCall).resolves.toMatchObject({ node: 'beta', name: 'repo' })
    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'beta',
      path: '/srv/beta/repo',
    })
  })
})
