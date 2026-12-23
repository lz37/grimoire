import {
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_STATUS,
  SigilError,
} from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { MirroringRpc } from '#arcanist/runtime/rpc'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { executeContract } from '#arcanist/tools/pipeline'

import { catalogWithRepo, contextFor, contract, ok } from './target-stages-fixture.js'

import type { NodeRegistryPort, RpcPort } from '#arcanist/ports/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { CallContext } from '#arcanist/tools/spec'

const repo = (registration: string, path = '/srv/repo') => ({
  name: 'repo',
  path,
  registration,
})

describe('WorkspaceCatalog registration identity', () => {
  it('locates a workspace with its authenticated node id and registration token', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])

    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'dev',
      path: '/srv/repo',
      nodeId: 'node-1',
      registration: 'boot-a:1',
    })
    expect(catalog.nodeIdOf('dev')).toBe('node-1')
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:1')
  })

  it('suppresses a late status answer from a replaced registration', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    const fence = catalog.fence('dev', 'repo')
    expect(catalog.current('dev', fence)).toBe(true)

    // Same node, same name and root: a reopen produces a new token.
    catalog.upsert('dev', 'node-1', repo('boot-a:2'))
    expect(catalog.current('dev', fence)).toBe(false)

    // A stale status answer carrying boot-a:1 must not overwrite boot-a:2.
    catalog.upsert('dev', 'node-1', repo('boot-a:1'), fence)
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')
  })

  it('allows a fresh reload answer but rejects an older answer after it', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    const beforeReload = catalog.fence('dev', 'repo')
    catalog.upsert('dev', 'node-1', repo('boot-a:2'), beforeReload)
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')

    // A late status answer for the pre-reload registration has a fence that
    // still names boot-a:1 while the mirror holds boot-a:2.
    catalog.upsert('dev', 'node-1', repo('boot-a:1'), beforeReload)
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')
  })

  it('does not confuse an unrelated workspace mutation with a stale target', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    const fence = catalog.fence('dev', 'repo')
    catalog.upsert('dev', 'node-1', { name: 'other', path: '/srv/other', registration: 'boot-a:9' })

    expect(catalog.current('dev', fence)).toBe(true)
    catalog.upsert('dev', 'node-1', repo('boot-a:1', '/moved/repo'), fence)
    expect(catalog.locate('repo')).toMatchObject({ path: '/moved/repo' })
  })

  it('suppresses a late listing from a replaced node identity', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-old', [repo('old:1')])
    const oldListing = catalog.fence('dev')

    catalog.replace('dev', 'node-new', [
      { name: 'fresh', path: '/srv/fresh', registration: 'new:1' },
    ])
    expect(catalog.current('dev', oldListing)).toBe(false)

    catalog.replace('dev', 'node-old', [repo('old:1')], oldListing)
    expect(catalog.nodeIdOf('dev')).toBe('node-new')
    expect(catalog.list('dev').map((entry) => entry.name)).toEqual(['fresh'])
  })

  it('does not let a whole-node fence apply after any workspace mutation', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    const listingFence = catalog.fence('dev')
    catalog.upsert('dev', 'node-1', { name: 'new', path: '/srv/new', registration: 'boot-a:2' })

    expect(catalog.current('dev', listingFence)).toBe(false)
    catalog.replace('dev', 'node-1', [repo('boot-a:1')], listingFence)
    expect(catalog.list('dev').map((entry) => entry.name)).toEqual(['new', 'repo'])
  })

  it('removes a workspace only for the identity and registration that closed it', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [
      repo('boot-a:2'),
      { name: 'keep', path: '/srv/keep', registration: 'boot-a:k' },
    ])

    catalog.remove('dev', 'repo', 'node-other', 'boot-a:2')
    catalog.remove('dev', 'repo', 'node-1', 'boot-a:1')
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')

    catalog.remove('dev', 'repo', 'node-1', 'boot-a:2')
    expect(catalog.list('dev').map((entry) => entry.name)).toEqual(['keep'])
  })

  it('removes with an identity fence when a late close names a moved node', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    catalog.remove('dev', 'repo', 'node-2', 'boot-a:1')
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:1')
  })

  it('never erases a reopened workspace from a late batch release', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [
      repo('boot-a:x1', '/srv/x'),
      { name: 'y', path: '/srv/y', registration: 'boot-a:y1' },
    ])
    // X closed and reopened while Y was still draining: the mirror now holds
    // X's replacement before the batch release answer arrives.
    catalog.upsert('dev', 'node-1', { name: 'x', path: '/srv/x', registration: 'boot-a:x2' })

    catalog.removeByIdentity('node-1', 'x', 'boot-a:x1')
    catalog.removeByIdentity('node-1', 'y', 'boot-a:y1')

    expect(catalog.registrationOf('dev', 'x')).toBe('boot-a:x2')
    expect(catalog.registrationOf('dev', 'y')).toBeUndefined()
  })

  it('keeps the whole-node listing revision unique across delete and recreate', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [repo('boot-a:1')])
    const before = catalog.fence('dev')
    expect(catalog.current('dev', before)).toBe(true)

    catalog.remove('dev', 'repo', 'node-1', 'boot-a:1')
    catalog.replace('dev', 'node-1', [repo('boot-a:2')])
    expect(catalog.current('dev', before)).toBe(false)
    expect(catalog.fence('dev').revision).toBeGreaterThan(before.revision ?? 0)

    // The same ABA fence must hold when a release removal empties the bucket.
    const beforeRelease = catalog.fence('dev')
    catalog.removeByIdentity('node-1', 'repo', 'boot-a:2')
    catalog.replace('dev', 'node-1', [repo('boot-a:3')])
    expect(catalog.current('dev', beforeRelease)).toBe(false)

    // A fence captured before the alias existed cannot match after the node's
    // listing came and went.
    const absent = catalog.fence('other')
    catalog.replace('other', 'node-2', [repo('boot-b:1')])
    catalog.remove('other', 'repo', 'node-2', 'boot-b:1')
    expect(catalog.current('other', absent)).toBe(false)
  })
})

describe('Bindings.list late mirror suppression', () => {
  it('never applies a listing that resolved after its node alias was replaced', async () => {
    const catalog = new WorkspaceCatalog()
    let currentId = 'node-old'
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, nodeId: 'node-old' }],
      info: async () => ({ name: 'dev', online: true, nodeId: 'node-old' }),
      nodeId: () => currentId,
    }
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const rpc: RpcPort = {
      request: vi.fn(async () => {
        started.resolve()
        await gate.promise
        return {
          workspaces: [
            {
              name: 'repo',
              path: '/srv/repo',
              status: 'running',
              lifecycle: 'open',
              holder_count: 1,
              lsp: [],
              mcp: [],
            },
          ],
        }
      }) as unknown as RpcPort['request'],
    }
    const bindings = new Bindings(registry, catalog, rpc, new NodeChains())
    const pending = bindings.list()
    await started.promise

    currentId = 'node-new'
    gate.resolve()
    await pending

    expect(catalog.list('dev')).toEqual([])
  })

  it('applies a stable node listing with each registration token', async () => {
    const catalog = new WorkspaceCatalog()
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, nodeId: 'node-1' }],
      info: async () => ({ name: 'dev', online: true, nodeId: 'node-1' }),
      nodeId: () => 'node-1',
    }
    const rpc: RpcPort = {
      request: vi.fn(async () => ({
        workspaces: [
          {
            name: 'repo',
            path: '/srv/repo',
            status: 'running',
            lifecycle: 'open',
            holder_count: 1,
            lsp: [],
            mcp: [],
            registration: 'boot-a:7',
          },
        ],
      })) as unknown as RpcPort['request'],
    }
    const bindings = new Bindings(registry, catalog, rpc, new NodeChains())

    await bindings.list()

    expect(catalog.locate('repo')).toEqual({
      kind: 'unique',
      node: 'dev',
      path: '/srv/repo',
      nodeId: 'node-1',
      registration: 'boot-a:7',
    })
  })
})

function callContext(): CallContext {
  return {
    agentId: 'child',
    signal: new AbortController().signal,
    deadlineMs: 1_000,
    log: () => {},
  }
}

function workspaceResponse(registration: string, lifecycle = 'open') {
  return {
    name: 'repo',
    path: '/srv/repo',
    status: lifecycle === 'closing' ? 'stopped' : 'running',
    lifecycle,
    holder_count: lifecycle === 'closing' ? 0 : 1,
    lsp: [],
    mcp: [],
    registration,
  }
}

describe('MirroringRpc binding lifetime', () => {
  it('ignores a late workspace answer after the node alias was replaced', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-old', [repo('old:1')])
    let currentId = 'node-old'
    const gate = Promise.withResolvers<void>()
    const inner: RpcPort = {
      async request<T>(): Promise<T> {
        await gate.promise
        return workspaceResponse('old:1') as T
      },
    }
    const rpc = new MirroringRpc(inner, catalog, callContext(), () => currentId)
    const pending = rpc.request('dev', METHOD_WORKSPACE_STATUS, { name: 'repo' })

    currentId = 'node-new'
    gate.resolve()
    await pending

    expect(catalog.nodeIdOf('dev')).toBe('node-old')
    expect(catalog.registrationOf('dev', 'repo')).toBe('old:1')
  })
  it('keeps the opened registration on follow-up status and MCP calls after a rebind', async () => {
    const catalog = new WorkspaceCatalog()
    let statusBinding: { workspace?: string; registration?: string } | undefined
    let mcpBinding: { workspace?: string; registration?: string } | undefined
    // The node's current registration changes when the alias is reopened; a
    // request bound to the original token must be refused as stale by the node.
    let nodeRegistration = 'boot-a:1'
    const inner: RpcPort = {
      async request<T>(
        _node: string,
        method: string,
        _params: unknown,
        options?: { readonly binding?: { workspace?: string; registration?: string } },
      ): Promise<T> {
        if (method === METHOD_WORKSPACE_OPEN) {
          nodeRegistration = 'boot-a:1'
          return workspaceResponse('boot-a:1') as T
        }
        if (method === METHOD_WORKSPACE_STATUS) {
          statusBinding = options?.binding
          if (statusBinding?.registration !== nodeRegistration) {
            throw new SigilError('precondition_failed', 'stale status binding', {
              data: { reason: 'stale_registration' },
            })
          }
          return workspaceResponse(nodeRegistration) as T
        }
        if (method === 'mcp.start') {
          mcpBinding = options?.binding
          if (mcpBinding?.registration !== nodeRegistration) {
            throw new SigilError('precondition_failed', 'stale mcp binding', {
              data: { reason: 'stale_registration' },
            })
          }
          return { servers: [] } as T
        }
        throw new Error(`unexpected ${method}`)
      },
    }
    const rpc = new MirroringRpc(inner, catalog, callContext(), () => 'node-1')
    await rpc.request('dev', METHOD_WORKSPACE_OPEN, { path: '/srv/repo', name: 'repo' })
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:1')

    // The alias is reopened to a new registration before the open's follow-up
    // calls run. They must still carry the original registration (or refuse
    // locally); sending the newer token would silently bind to the new target.
    nodeRegistration = 'boot-a:2'
    catalog.upsert('dev', 'node-1', {
      name: 'repo',
      path: '/srv/repo',
      registration: 'boot-a:2',
    })
    const status = await rpc.request('dev', METHOD_WORKSPACE_STATUS, { name: 'repo' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(status).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    if (statusBinding !== undefined) {
      expect(statusBinding.registration).toBe('boot-a:1')
      expect(statusBinding.workspace).toBe('repo')
    }

    const mcp = await rpc.request('dev', 'mcp.start', { workspace: 'repo' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(mcp).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    if (mcpBinding !== undefined) {
      expect(mcpBinding.registration).toBe('boot-a:1')
      expect(mcpBinding.workspace).toBe('repo')
    }
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')
  })

  it('never erases a later registration from a close answer for an older one', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [
      { name: 'repo', path: '/srv/repo', registration: 'boot-a:2' },
    ])
    const inner: RpcPort = {
      async request<T>(_node: string, method: string): Promise<T> {
        expect(method).toBe(METHOD_WORKSPACE_CLOSE)
        return workspaceResponse('boot-a:1', 'closing') as T
      },
    }
    const rpc = new MirroringRpc(inner, catalog, callContext(), () => 'node-1')
    await rpc.request('dev', METHOD_WORKSPACE_CLOSE, { name: 'repo', timeout_ms: 1_000 })

    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')
  })

  it('ignores a close that resolves after the alias was rebound in flight', async () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('dev', 'node-1', [
      { name: 'repo', path: '/srv/repo', registration: 'boot-a:2' },
    ])
    const gate = Promise.withResolvers<void>()
    const inner: RpcPort = {
      async request<T>(_node: string, method: string): Promise<T> {
        expect(method).toBe(METHOD_WORKSPACE_CLOSE)
        await gate.promise
        return workspaceResponse('boot-a:2', 'closing') as T
      },
    }
    const rpc = new MirroringRpc(inner, catalog, callContext(), () => 'node-1')
    const pending = rpc.request('dev', METHOD_WORKSPACE_CLOSE, {
      name: 'repo',
      timeout_ms: 1_000,
    })
    await vi.waitFor(() => {
      expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:2')
    })
    catalog.upsert('dev', 'node-1', {
      name: 'repo',
      path: '/srv/repo',
      registration: 'boot-a:3',
    })
    gate.resolve()
    await pending
    expect(catalog.registrationOf('dev', 'repo')).toBe('boot-a:3')
  })
})

describe('result target dispatch', () => {
  it('bypasses normal target resolution without consulting the default target', async () => {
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

    const produced = await executeContract(
      contract('read'),
      capture,
      { target: 'result', path: '.' },
      contextFor(store),
      stages,
    )

    expect(produced.isError).toBeUndefined()
    expect(seen).toEqual([undefined])
    expect(store.get('child')?.defaultTarget).toEqual({
      kind: 'workspace',
      workspace: 'repo',
    })
    // An ordinary read still resolves the default workspace normally.
    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    expect(seen[1]).toMatchObject({ kind: 'workspace', node: 'dev', workspace: 'repo' })
    expect(
      (await executeContract(contract('read'), ok, { path: 'README' }, contextFor(store), stages))
        .isError,
    ).toBeUndefined()
  })
})
