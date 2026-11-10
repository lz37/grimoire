import { describe, expect, it, vi } from 'vitest'
import { mcpTool } from '#arcanist/tools/mcp'
import { makeContext } from '../support/context.js'

describe('mcp tool', () => {
  it('lists without a scope when neither side names one', async () => {
    const list = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({ mcp: { list, call: vi.fn(), resource: vi.fn(), control: vi.fn() } })

    await mcpTool.execute({}, ctx)

    expect(list).toHaveBeenCalledWith(undefined, undefined)
  })

  it('calls with explicit fields and the resolved root', async () => {
    const call = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      mcp: { list: vi.fn(), call, resource: vi.fn(), control: vi.fn() },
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
    )
  })

  it('passes the inline budget and keeps every other schema field', async () => {
    const call = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const resource = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      mcp: { list: vi.fn(), call, resource, control: vi.fn() },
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
    )
    expect(resource).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'file:///tmp/a',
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
})
