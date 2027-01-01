import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import {
  workspaceClose,
  workspaceList,
  workspaceOpen,
  workspaceStatus,
} from '#arcanist/operations/workspace'
import { workspaceSource } from '#arcanist/sources/workspace'
import { validateArguments } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'
import { rpcFixture } from '../support/rpc.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { WorkspaceSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ok: Produced = { value: { ok: true }, text: 'ok' }

/** The receipt the node answers after the start pass: the open's own shape. */
const observedOpen: Produced = {
  value: {
    target: 'ws:proj',
    node: 'dev',
    name: 'proj',
    path: '/work/project',
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
  },
  text: 'target=ws:proj node=dev workspace=proj path=/work/project (running) lifecycle=open holders=1',
}

function context(target: ResolvedTarget, workspace: Partial<WorkspaceSource>): OperationContext {
  const base = makeContext({
    bindings: {
      nodesFor: (name) => (name === 'proj' ? ['dev'] : []),
      locate: (name) =>
        name === 'proj'
          ? { kind: 'unique', node: 'dev', path: '/roots/dev/proj' }
          : { kind: 'unknown' },
      root: (node, name) => `/roots/${node}/${name}`,
      list: vi.fn(),
      bind: vi.fn(),
      unbind: vi.fn(),
    },
  })
  return {
    ...base,
    workspace: { ...base.workspace, observe: vi.fn(async () => observedOpen), ...workspace },
    target,
  }
}

describe('flat workspace operations', () => {
  it('opens, starts, then reads the status the open led to', async () => {
    const calls: string[] = []
    const list = vi.fn<WorkspaceSource['list']>(async () => ok)
    const open = vi.fn(async () => {
      calls.push('open')
      return {
        value: { node: 'dev', name: 'proj', path: '/work/project', status: 'stopped' },
        text: 'dev/proj',
      }
    })
    const observe = vi.fn(async () => {
      calls.push('observe')
      return observedOpen
    })
    const ctx = context({ kind: 'node', node: 'dev' }, { list, open, observe })
    const control = vi.spyOn(ctx.mcp, 'control').mockImplementation(async () => {
      calls.push('start')
      return { value: { workspace: 'proj', servers: [] }, text: 'start all servers' }
    })

    await expect(workspaceList({ selector: ['1-10'] }, ctx)).resolves.toBe(ok)
    await expect(workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)).resolves.toEqual(
      observedOpen,
    )

    expect(list).toHaveBeenCalledTimes(1)
    const [listNode, listSelector, filter] = list.mock.calls[0] ?? []
    expect(listNode).toBe('dev')
    expect(listSelector).toEqual(['1-10'])
    expect(typeof filter?.node).toBe('function')
    expect(typeof filter?.workspace).toBe('function')
    expect(open).toHaveBeenCalledWith('dev', '/work/project', 'proj', {
      enforceUniqueName: true,
      agent: 'agent',
    })
    expect(control).toHaveBeenCalledWith({ node: 'dev', workspace: 'proj' }, 'start')
    expect(observe).toHaveBeenCalledWith('dev', 'proj', true)
    expect(calls).toEqual(['open', 'start', 'observe'])
  })

  it('reports every MCP startup outcome beside the observed status', async () => {
    const open = vi.fn(async () => ({
      value: {
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'stopped',
        mcp: ['good', 'bad'],
      },
      text: 'dev/proj',
    }))
    const degraded: Produced = {
      value: {
        target: 'ws:proj',
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'degraded',
        lifecycle: 'open',
        holder_count: 1,
        mcp: ['good', 'bad'],
      },
      text: 'target=ws:proj node=dev workspace=proj path=/work/project (degraded) lifecycle=open holders=1 mcp [good, bad]',
    }
    const observe = vi.fn(async () => degraded)
    const ctx = context({ kind: 'node', node: 'dev' }, { open, observe })
    vi.spyOn(ctx.mcp, 'control').mockResolvedValue({
      value: {
        workspace: 'proj',
        servers: [
          { server: 'good', status: 'running' },
          {
            server: 'bad',
            status: 'degraded',
            error: { code: 'upstream_error', message: 'missing command' },
          },
        ],
      },
      text: 'start all servers',
    })

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.value).toMatchObject({ target: 'ws:proj', name: 'proj', status: 'degraded' })
    expect(result.text).toBe(degraded.text)
    expect(observe).toHaveBeenCalledWith('dev', 'proj', true)
    expect(result.advisories).toHaveLength(1)
    expect(result.advisories?.[0]?.kind).toBe('mcp_startup')
    expect(result.advisories?.[0]?.fields()).toMatchObject({
      mcp_server_statuses: [
        { server: 'good', status: 'running' },
        { server: 'bad', status: 'degraded', error: { message: 'missing command' } },
      ],
    })
    expect(result.advisories?.[0]?.render()).toContain('bad: degraded — missing command')
  })

  it('keeps the open when the start request fails and reports every declared server', async () => {
    const open = vi.fn(async () => ({
      value: {
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'stopped',
        mcp: ['files', 'search'],
      },
      text: 'dev/proj',
    }))
    const observe = vi.fn(async () => observedOpen)
    const ctx = context({ kind: 'node', node: 'dev' }, { open, observe })
    vi.spyOn(ctx.mcp, 'control').mockRejectedValue(
      new SigilError('timeout', 'dev: mcp.start timed out'),
    )

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.value).toMatchObject({ name: 'proj', status: 'running' })
    expect(result.text).toBe(observedOpen.text)
    expect(observe).toHaveBeenCalledWith('dev', 'proj', true)
    expect(result.advisories).toHaveLength(1)
    expect(result.advisories?.[0]?.kind).toBe('mcp_startup')
    expect(result.advisories?.[0]?.fields()).toMatchObject({
      mcp_server_statuses: [
        {
          server: 'files',
          status: 'degraded',
          error: { code: 'timeout', message: 'dev: mcp.start timed out' },
        },
        {
          server: 'search',
          status: 'degraded',
          error: { code: 'timeout', message: 'dev: mcp.start timed out' },
        },
      ],
    })
    expect(result.advisories?.[0]?.render()).toContain('files: degraded — dev: mcp.start timed out')
  })

  it('answers a start request that only fails at its deadline instead of failing the open', async () => {
    const open = vi.fn(async () => ({
      value: {
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'stopped',
        mcp: ['files'],
      },
      text: 'dev/proj',
    }))
    const ctx = context({ kind: 'node', node: 'dev' }, { open })
    vi.useFakeTimers()
    try {
      vi.spyOn(ctx.mcp, 'control').mockImplementation(async () => {
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, 5000)
        await promise
        throw new SigilError('timeout', 'dev: mcp.start exceeded 5000 ms')
      })

      const pending = workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)
      await vi.advanceTimersByTimeAsync(5000)
      const result = await pending

      expect(result.value).toMatchObject({ name: 'proj', status: 'running' })
      expect(result.advisories?.[0]?.fields()).toMatchObject({
        mcp_server_statuses: [{ server: 'files', status: 'degraded', error: { code: 'timeout' } }],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('observes a workspace with no configured servers even when the start request fails', async () => {
    const open = vi.fn(async () => ({
      value: { node: 'dev', name: 'proj', path: '/work/project', status: 'stopped' },
      text: 'dev/proj',
    }))
    const observe = vi.fn(async () => observedOpen)
    const ctx = context({ kind: 'node', node: 'dev' }, { open, observe })
    vi.spyOn(ctx.mcp, 'control').mockRejectedValue(
      new SigilError('node_offline', 'dev: link closed'),
    )

    await expect(workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)).resolves.toEqual(
      observedOpen,
    )

    expect(observe).toHaveBeenCalledWith('dev', 'proj', true)
  })

  it('names a non-transport start failure mcp_unavailable', async () => {
    const open = vi.fn(async () => ({
      value: {
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'stopped',
        mcp: ['files'],
      },
      text: 'dev/proj',
    }))
    const ctx = context({ kind: 'node', node: 'dev' }, { open })
    vi.spyOn(ctx.mcp, 'control').mockRejectedValue(new Error('start seam is not mounted'))

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.value).toMatchObject({ name: 'proj', status: 'running' })
    expect(result.text).toBe(observedOpen.text)
    expect(result.advisories?.[0]?.fields()).toMatchObject({
      mcp_server_statuses: [
        {
          server: 'files',
          status: 'degraded',
          error: { code: 'mcp_unavailable', message: 'start seam is not mounted' },
        },
      ],
    })
  })

  it('keeps the successful open and says the current status was not obtained', async () => {
    const open = vi.fn(async () => ({
      value: {
        node: 'dev',
        name: 'proj',
        path: '/work/project',
        status: 'stopped',
        lifecycle: 'open',
        holder_count: 1,
        mcp: ['files'],
        lsp: ['tsgo'],
      },
      text: 'target=ws:proj node=dev workspace=proj path=/work/project (stopped) lifecycle=open holders=1 mcp [files] lsp [tsgo]',
    }))
    const observe = vi.fn(async () => {
      throw new SigilError('timeout', 'dev: workspace.status timed out')
    })
    const ctx = context({ kind: 'node', node: 'dev' }, { open, observe })
    vi.spyOn(ctx.mcp, 'control').mockResolvedValue({
      value: { workspace: 'proj', servers: [{ server: 'files', status: 'running' }] },
      text: 'started files',
    })

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.isError).toBeUndefined()
    // The pre-start snapshot is not current: no status travels in the value or
    // the body, and the body says why.
    expect(result.value).toStrictEqual({
      target: 'ws:proj',
      node: 'dev',
      name: 'proj',
      path: '/work/project',
      lifecycle: 'open',
      holder_count: 1,
      mcp: ['files'],
      lsp: ['tsgo'],
    })
    expect(result.text).toBe(
      'target=ws:proj node=dev workspace=proj path=/work/project lifecycle=open holders=1 mcp [files] lsp [tsgo]\n' +
        'open succeeded; current status was not obtained: dev: workspace.status timed out',
    )
    expect(result.advisories?.[0]?.kind).toBe('mcp_startup')
    expect(result.advisories?.[0]?.fields()).toMatchObject({
      mcp_server_statuses: [{ server: 'files', status: 'running' }],
    })
  })

  it('does not advertise a bound workspace target the opening agent is denied', async () => {
    const bound = {
      node: 'dev',
      name: 'secret',
      path: '/work/secret',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 1,
    }
    const open = vi.fn(async () => ({
      value: { ...bound, target: 'ws:secret' },
      text: 'target=ws:secret node=dev workspace=secret path=/work/secret (stopped) lifecycle=open holders=1',
      parts: [{ type: 'text' as const, text: 'rules push' }],
    }))
    const requests: [string, string, unknown][] = []
    const source = workspaceSource(
      rpcFixture((node, method, params) => {
        requests.push([node, method, params])
        return { ...bound, status: 'running', lsp: [], mcp: [] }
      }),
      makeContext().bindings,
    )
    const denied = {
      permissions: {
        allow: [{ kind: 'node' as const, node: 'dev' }],
        deny: [{ kind: 'workspace' as const, workspace: 'secret' }],
      },
    }
    const observedBase = context({ kind: 'node', node: 'dev' }, { ...source, open })
    const observedResult = await workspaceOpen(
      { path: '/work/secret', name: 'secret' },
      { ...observedBase, access: denied },
    )

    expect(requests).toEqual([['dev', 'workspace.status', { name: 'secret' }]])
    expect(observedResult.value).toMatchObject({
      target: null,
      node: 'dev',
      name: 'secret',
      path: '/work/secret',
      status: 'running',
    })
    expect(observedResult.text).not.toContain('ws:secret')
    expect(observedResult.text).toContain(
      'target=none node=dev workspace=secret path=/work/secret (running) lifecycle=open holders=1',
    )
    expect(observedResult.parts).toEqual([{ type: 'text', text: 'rules push' }])

    const failing = vi.fn(async () => {
      throw new SigilError('timeout', 'dev: workspace.status timed out')
    })
    const unobservedBase = context({ kind: 'node', node: 'dev' }, { open, observe: failing })
    const unobservedResult = await workspaceOpen(
      { path: '/work/secret', name: 'secret' },
      { ...unobservedBase, access: denied },
    )

    expect(unobservedResult.value).toMatchObject({
      target: null,
      node: 'dev',
      name: 'secret',
      path: '/work/secret',
    })
    expect(unobservedResult.text).not.toContain('ws:secret')
    expect(unobservedResult.text).toBe(
      'target=none node=dev workspace=secret path=/work/secret lifecycle=open holders=1\n' +
        'open succeeded; current status was not obtained: dev: workspace.status timed out',
    )
    expect(unobservedResult.parts).toEqual([{ type: 'text', text: 'rules push' }])
  })

  it('keeps the actual bound name on both observed and unobserved success paths', async () => {
    const bound = {
      node: 'dev',
      name: 'canonical',
      path: '/work/link',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 1,
    }
    const open = vi.fn(async () => ({
      value: { ...bound, target: 'ws:canonical' },
      text: 'target=ws:canonical node=dev workspace=canonical path=/work/link (stopped) lifecycle=open holders=1',
      parts: [{ type: 'text' as const, text: 'rules push' }],
    }))
    const observe = vi.fn(async () => ({
      value: { ...bound, target: 'ws:canonical', status: 'running' },
      text: 'target=ws:canonical node=dev workspace=canonical path=/work/link (running) lifecycle=open holders=1',
    }))
    const observedCtx = context({ kind: 'node', node: 'dev' }, { open, observe })
    const observed = await workspaceOpen({ path: '/work/link' }, observedCtx)

    expect(observe).toHaveBeenCalledWith('dev', 'canonical', true)
    expect(observed.value).toMatchObject({
      target: 'ws:canonical',
      node: 'dev',
      name: 'canonical',
      path: '/work/link',
    })
    expect(observed.text).toBe(
      'target=ws:canonical node=dev workspace=canonical path=/work/link (running) lifecycle=open holders=1',
    )
    expect(observed.parts).toEqual([{ type: 'text', text: 'rules push' }])

    const failing = vi.fn(async () => {
      throw new SigilError('timeout', 'dev: workspace.status timed out')
    })
    const unobservedCtx = context({ kind: 'node', node: 'dev' }, { open, observe: failing })
    const unobserved = await workspaceOpen({ path: '/work/link' }, unobservedCtx)

    expect(unobserved.value).toMatchObject({
      target: 'ws:canonical',
      node: 'dev',
      name: 'canonical',
      path: '/work/link',
    })
    expect(unobserved.text).toBe(
      'target=ws:canonical node=dev workspace=canonical path=/work/link lifecycle=open holders=1\n' +
        'open succeeded; current status was not obtained: dev: workspace.status timed out',
    )
    expect(unobserved.parts).toEqual([{ type: 'text', text: 'rules push' }])
  })

  it('derives close and status identity from the workspace target', async () => {
    const close = vi.fn(async () => ok)
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close, status })

    await expect(workspaceClose({ timeout_ms: 1000 }, ctx)).resolves.toBe(ok)
    await expect(workspaceStatus({}, ctx)).resolves.toBe(ok)
    await expect(workspaceStatus({ selector: ['1-32'] }, ctx)).resolves.toBe(ok)

    expect(close).toHaveBeenCalledWith('dev', 'proj', {
      timeoutMs: 1000,
      coordinateOpen: true,
      agent: 'agent',
    })
    expect(status.mock.calls).toEqual([
      ['dev', 'proj', []],
      ['dev', 'proj', ['1-32']],
    ])
  })

  it('rejects mixed coordinates before the node is asked', async () => {
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { status })

    await expect(workspaceStatus({ selector: ['1-2', 'folded:3'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'workspace.status' },
    })
    expect(status).not.toHaveBeenCalled()
  })

  it('stays workspace-only: a node target has no status page to report', async () => {
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'node', node: 'dev' }, { status })

    await expect(workspaceStatus({}, ctx)).rejects.toThrow(
      'workspace target resolved without a name',
    )
    expect(status).not.toHaveBeenCalled()
  })

  it('leaves the lease agent absent for a call outside any Agent', async () => {
    const open = vi.fn(async () => ({
      value: { node: 'dev', name: 'proj', path: '/work/project', status: 'stopped' },
      text: 'dev/proj',
    }))
    const close = vi.fn(async () => ok)
    const base = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { open, close })
    const ctx = { ...base, agentId: 'unknown' }

    await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)
    await workspaceClose({ timeout_ms: 250 }, ctx)

    expect(open).toHaveBeenCalledWith('dev', '/work/project', 'proj', { enforceUniqueName: true })
    expect(close).toHaveBeenCalledWith('dev', 'proj', {
      timeoutMs: 250,
      coordinateOpen: true,
    })
  })

  it('applies the Pkl close default only when timeout is omitted', async () => {
    const contract = CONTRACTS.find((entry) => entry.name === 'ws_close')
    if (contract === undefined) throw new Error('missing ws_close contract')
    const close = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close })

    const omitted = validateArguments(contract.parameters, {})
    expect(omitted.timeout_ms).toBe(10_000)
    await workspaceClose(omitted, ctx)
    expect(close).toHaveBeenCalledWith('dev', 'proj', {
      timeoutMs: 10_000,
      coordinateOpen: true,
      agent: 'agent',
    })

    const explicit = validateArguments(contract.parameters, { timeout_ms: 250 })
    expect(explicit.timeout_ms).toBe(250)
  })

  it('leaves an unvalidated omission to the contract boundary instead of inventing a budget', async () => {
    const close = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close })

    await expect(workspaceClose({}, ctx)).rejects.toThrow(
      'validated argument timeout_ms is not a number',
    )
    expect(close).not.toHaveBeenCalled()
  })
})
