/**
 * The read view through the real `read` tool and a real plugin host.
 *
 * Adapter tests prove each root in isolation; this file proves the dispatcher,
 * the declared output schema and the native renderer agree when the tool is
 * installed on an Agent. Node metadata must not touch the socket, workspace
 * metadata must ask it exactly once, docs selectors must stay local, and the
 * result address must fail loudly until the store exists.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

const EXEC = { signal: new AbortController().signal } as never
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

const WORKSPACE = {
  name: 'proj',
  path: '/work/proj',
  status: 'stopped',
  lsp: [],
  mcp: [],
} as const

/** Start one plugin host, one Agent read tool, and one answerable node. */
async function serve(): Promise<{
  host: PluginHost
  tool: ToolDefinition
  node: FakeNode
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'read')
  if (tool === undefined) throw new Error('the agent scope has no read tool')
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      if (request.method === 'workspace.list') {
        node.send({
          type: 'response',
          id: request.id,
          ok: true,
          result: { workspaces: [WORKSPACE] },
        })
        return
      }
      node.send({ type: 'response', id: request.id, ok: true, result: {} })
    },
  })
  nodes.push(node)
  await node.welcome
  return { host, tool, node }
}

/** The numbered text of one window, joined for a compact assertion. */
function text(value: unknown): string {
  const { lines } = value as { lines: { number: number; text: string }[] }
  return lines.map((line) => line.text).join('\n')
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('read view integration', () => {
  it('reads node metadata from the registry without a request', async () => {
    const { tool, node } = await serve()

    const single = await tool.execute({ file_path: 'res://node/alpha/meta' }, EXEC)
    expect(validateJsonSchemaValue(tool.output.schema, single)).toEqual([])
    expect(single).toMatchObject({
      path: 'res://node/alpha/meta',
      content_type: 'application/json',
      offset: 1,
    })
    expect(text(single)).toContain('"name": "alpha"')
    expect(node.requests).toEqual([])

    const collection = await tool.execute({ file_path: 'res://node' }, EXEC)
    expect(validateJsonSchemaValue(tool.output.schema, collection)).toEqual([])
    expect(collection).toMatchObject({ path: 'res://node', content_type: 'application/json' })
    expect(text(collection)).toContain('"nodes": [')
    expect(node.requests).toEqual([])
  })

  it('reads workspace metadata from one live list request', async () => {
    const { tool, node } = await serve()

    const collection = await tool.execute({ file_path: 'res://ws/alpha' }, EXEC)
    expect(validateJsonSchemaValue(tool.output.schema, collection)).toEqual([])
    expect(collection).toMatchObject({
      path: 'res://ws/alpha',
      content_type: 'application/json',
    })
    expect(text(collection)).toContain('"uri": "res://ws/alpha/proj"')
    expect(node.requests.map((request) => request.method)).toEqual(['workspace.list'])

    const meta = await tool.execute({ file_path: 'res://ws/alpha/proj/meta' }, EXEC)
    expect(validateJsonSchemaValue(tool.output.schema, meta)).toEqual([])
    expect(meta).toMatchObject({
      path: 'res://ws/alpha/proj/meta',
      content_type: 'application/json',
    })
    expect(text(meta)).toContain('"path": "/work/proj"')
    expect(node.requests.map((request) => request.method)).toEqual([
      'workspace.list',
      'workspace.list',
    ])
  })

  it('applies a selector to docs locally and keeps the plain address', async () => {
    const { tool, node } = await serve()

    const value = await tool.execute({ file_path: 'res://docs:2-3' }, EXEC)
    expect(validateJsonSchemaValue(tool.output.schema, value)).toEqual([])
    expect(value).toMatchObject({
      path: 'res://docs',
      offset: 2,
      content_type: 'text/plain',
    })
    expect((value as { lines: unknown[] }).lines).toHaveLength(2)
    expect(node.requests).toEqual([])

    const rendered = tool.output.render({ file_path: 'res://docs:2-3' }, value as never)
    expect(rendered[0]).toMatchObject({ type: 'text' })
    if (rendered[0]?.type === 'text') expect(rendered[0].text).toContain('<path>res://docs</path>')
  })

  it('recognizes a result address and refuses to invent its content', async () => {
    const { tool, node } = await serve()

    await expect(tool.execute({ file_path: 'res://result/abc' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('result snapshot'),
    })
    expect(node.requests).toEqual([])
  })

  it('routes res://global and fails closed without a storage domain', async () => {
    const { tool, node } = await serve()

    const refused = [
      'res://global',
      'res://global/AGENTS.md',
      'res://global/skills/report/SKILL.md',
    ].map(async (filePath) => {
      await expect(tool.execute({ file_path: filePath }, EXEC)).rejects.toMatchObject({
        code: 'path_invalid',
        data: { reason: 'storage_unavailable' },
      })
    })
    await Promise.all(refused)
    // A refused global read is local: the node is never asked for anything.
    expect(node.requests).toEqual([])
  })
})
