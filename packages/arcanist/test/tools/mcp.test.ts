import { describe, expect, it, vi } from 'vitest'

import { mcpTool } from '#arcanist/tools/mcp'

import { makeContext } from '../support/context.js'

describe('mcp tool', () => {
  it('lists without a scope when neither side names one', async () => {
    const list = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({
      mcp: {
        list,
        describe: vi.fn(),
        resources: vi.fn(),
        call: vi.fn(),
        resource: vi.fn(),
        control: vi.fn(),
        reload: vi.fn(),
        hostList: vi.fn(),
        hostResources: vi.fn(),
        hostResource: vi.fn(),
        hostDescribe: vi.fn(),
        hostReload: vi.fn(),
        hostCall: vi.fn(),
      },
    })

    await mcpTool.execute({}, ctx)

    expect(list).toHaveBeenCalledWith(undefined, undefined, undefined)
  })

  it('calls with explicit fields and the resolved root', async () => {
    const call = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      mcp: {
        list: vi.fn(),
        describe: vi.fn(),
        resources: vi.fn(),
        call,
        resource: vi.fn(),
        control: vi.fn(),
        reload: vi.fn(),
        hostList: vi.fn(),
        hostResources: vi.fn(),
        hostResource: vi.fn(),
        hostDescribe: vi.fn(),
        hostReload: vi.fn(),
        hostCall: vi.fn(),
      },
    })

    await mcpTool.execute(
      { action: 'call', server: 'files', tool: 'read_file', arguments: { path: '/tmp/a' } },
      ctx,
    )

    expect(call).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'read_file',
      { path: '/tmp/a' },
      undefined,
      'grouped',
      { signal: ctx.signal },
    )
  })

  it('passes the inline budget and keeps every other schema field', async () => {
    const call = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const resource = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      mcp: {
        list: vi.fn(),
        describe: vi.fn(),
        resources: vi.fn(),
        call,
        resource,
        control: vi.fn(),
        reload: vi.fn(),
        hostList: vi.fn(),
        hostResources: vi.fn(),
        hostResource: vi.fn(),
        hostDescribe: vi.fn(),
        hostReload: vi.fn(),
        hostCall: vi.fn(),
      },
    })

    await mcpTool.execute(
      { action: 'call', server: 'files', tool: 'read_file', arguments: {}, max_bytes: 4096 },
      ctx,
    )
    await mcpTool.execute(
      { action: 'resource', server: 'files', uri: 'file:///tmp/a', max_bytes: 8192 },
      ctx,
    )

    expect(call).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'read_file',
      {},
      4096,
      'grouped',
      { signal: ctx.signal },
    )
    expect(resource).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'file:///tmp/a',
      undefined,
      8192,
    )
  })

  it('gains only max_bytes in its parameter schema', () => {
    const properties = mcpTool.parameters.properties as Record<string, { type?: string }>
    expect(Object.keys(properties).toSorted()).toEqual([
      'action',
      'arguments',
      'max_bytes',
      'node',
      'selector',
      'server',
      'tool',
      'uri',
      'workspace',
    ])
    expect(properties.max_bytes).toMatchObject({ type: 'integer', minimum: 1 })
  })

  it('requires a node for a call', async () => {
    const ctx = makeContext()
    await expect(
      mcpTool.execute({ action: 'call', server: 'files', tool: 'x' }, ctx),
    ).rejects.toMatchObject({ code: 'node_required' })
  })

  it('describes one selected tool page and reads a selected resource page', async () => {
    const describe = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const resources = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const resource = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      mcp: {
        list: vi.fn(),
        describe,
        resources,
        call: vi.fn(),
        resource,
        control: vi.fn(),
        reload: vi.fn(),
        hostList: vi.fn(),
        hostResources: vi.fn(),
        hostResource: vi.fn(),
        hostDescribe: vi.fn(),
        hostReload: vi.fn(),
        hostCall: vi.fn(),
      },
    })

    await mcpTool.execute(
      { action: 'describe', server: 'files', tool: 'read', selector: ['3-3'] },
      ctx,
    )
    await mcpTool.execute({ action: 'resources', server: 'files', selector: ['2-2'] }, ctx)
    await mcpTool.execute(
      { action: 'resource', server: 'files', uri: 'file:///a', selector: ['1-2', 'raw'] },
      ctx,
    )

    expect(describe).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'read',
      ['3-3'],
    )
    expect(resources).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      ['2-2'],
    )
    expect(resource).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'file:///a',
      ['1-2', 'raw'],
      undefined,
    )
  })

  it('requires one server for a list selector', async () => {
    const ctx = makeContext({ anchor: { node: 'dev', workspace: 'proj' } })
    await expect(mcpTool.execute({ action: 'list', selector: ['2-2'] }, ctx)).rejects.toMatchObject(
      {
        code: 'bad_frame',
        data: { reason: 'target_required', field: 'selector' },
      },
    )
  })

  it('rejects list with a tool and points at describe', async () => {
    const ctx = makeContext({ anchor: { node: 'dev', workspace: 'proj' } })
    await expect(mcpTool.execute({ action: 'list', tool: 'read_file' }, ctx)).rejects.toMatchObject(
      {
        code: 'bad_frame',
        message: 'list does not take tool; use action describe',
        data: { reason: 'invalid_params', field: 'tool' },
      },
    )
  })
})
