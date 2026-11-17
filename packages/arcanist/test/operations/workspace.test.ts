import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import {
  workspaceClose,
  workspaceList,
  workspaceOpen,
  workspaceStatus,
} from '#arcanist/operations/workspace'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { WorkspaceSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ok: Produced = { value: { ok: true }, text: 'ok' }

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
  return { ...base, workspace: { ...base.workspace, ...workspace }, target }
}

describe('flat workspace operations', () => {
  it('lists and opens on the selected node', async () => {
    const list = vi.fn(async () => ok)
    const open = vi.fn(async () => ({
      value: { node: 'dev', name: 'proj', path: '/work/project', status: 'stopped' },
      text: 'dev/proj',
    }))
    const ctx = context({ kind: 'node', node: 'dev' }, { list, open })
    const control = vi.spyOn(ctx.mcp, 'control')

    await expect(workspaceList({ selector: ['1-10'] }, ctx)).resolves.toBe(ok)
    await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(list).toHaveBeenCalledWith('dev', ['1-10'], {
      node: expect.any(Function),
      workspace: expect.any(Function),
    })
    expect(open).toHaveBeenCalledWith('dev', '/work/project', 'proj', {
      enforceUniqueName: true,
      agent: 'agent',
    })
    expect(control).toHaveBeenCalledWith({ node: 'dev', workspace: 'proj' }, 'start')
  })

  it('reports every MCP startup outcome without rolling back the open', async () => {
    const open = vi.fn(async () => ({
      value: { node: 'dev', name: 'proj', path: '/work/project', status: 'degraded' },
      text: 'dev/proj',
    }))
    const ctx = context({ kind: 'node', node: 'dev' }, { open })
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

    expect(result.value).toMatchObject({ name: 'proj', status: 'degraded' })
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
    const ctx = context({ kind: 'node', node: 'dev' }, { open })
    vi.spyOn(ctx.mcp, 'control').mockRejectedValue(
      new SigilError('timeout', 'dev: mcp.start timed out'),
    )

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.value).toMatchObject({ name: 'proj', status: 'stopped' })
    expect(result.text).toBe('dev/proj')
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

      expect(result.value).toMatchObject({ name: 'proj' })
      expect(result.advisories?.[0]?.fields()).toMatchObject({
        mcp_server_statuses: [{ server: 'files', status: 'degraded', error: { code: 'timeout' } }],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays silent when a workspace with no configured servers cannot start them', async () => {
    const open = vi.fn(async () => ({
      value: { node: 'dev', name: 'proj', path: '/work/project', status: 'stopped' },
      text: 'dev/proj',
    }))
    const ctx = context({ kind: 'node', node: 'dev' }, { open })
    vi.spyOn(ctx.mcp, 'control').mockRejectedValue(
      new SigilError('node_offline', 'dev: link closed'),
    )

    const result = await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(result.value).toMatchObject({ name: 'proj' })
    expect(result.advisories).toBeUndefined()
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

  it('derives close and status identity from the workspace target', async () => {
    const close = vi.fn(async () => ok)
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close, status })

    await expect(workspaceClose({ timeout: 1000 }, ctx)).resolves.toBe(ok)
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

  it('rejects raw on the combined service page before the node is asked', async () => {
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { status })

    await expect(workspaceStatus({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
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
    await workspaceClose({ timeout: 250 }, ctx)

    expect(open).toHaveBeenCalledWith('dev', '/work/project', 'proj', { enforceUniqueName: true })
    expect(close).toHaveBeenCalledWith('dev', 'proj', {
      timeoutMs: 250,
      coordinateOpen: true,
    })
  })

  it('refuses a flat close that omits the required millisecond timeout', async () => {
    const close = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close })

    await expect(workspaceClose({}, ctx)).rejects.toThrow(
      'validated argument timeout is not a number',
    )
    expect(close).not.toHaveBeenCalled()
  })
})
