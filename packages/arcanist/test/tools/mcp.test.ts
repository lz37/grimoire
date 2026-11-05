import { describe, expect, it, vi } from 'vitest'
import { mcpTool } from '#arcanist/tools/mcp'
import { makeContext } from '../support/context.js'

describe('mcp tool', () => {
  it('lists without a scope when neither side names one', async () => {
    const list = vi.fn(async () => ({
      value: {},
      content: [{ type: 'text' as const, text: 'ok' }],
    }))
    const ctx = makeContext({ mcp: { list, call: vi.fn(), resource: vi.fn(), control: vi.fn() } })

    await mcpTool.execute({}, ctx)

    expect(list).toHaveBeenCalledWith(undefined, undefined)
  })

  it('calls with explicit fields and the resolved root', async () => {
    const call = vi.fn(async () => ({
      value: {},
      content: [{ type: 'text' as const, text: 'ok' }],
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
    )
  })

  it('requires a node for a call', async () => {
    const ctx = makeContext()
    await expect(
      mcpTool.execute({ action: 'call', server: 'files', tool: 'x' }, ctx),
    ).rejects.toMatchObject({ code: 'node_required' })
  })
})
