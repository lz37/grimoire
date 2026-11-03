/**
 * Node rows carry a bounded description summary and the address of the full
 * text — never the text itself.
 *
 * The full description is a read resource, so a listing must stay one line per
 * node even when an operator wrote paragraphs. These tests assert the projection
 * on both listing shapes and the code-point boundary the summary is cut on.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { connectFakeNode, keypair, type FakeNode, type KeyMaterial } from 'sigil/testing'
import { startPlugin, type PluginHost, type PluginHostOptions } from '../../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

/** One started plugin and the `res` tool an agent scope resolves. */
async function serve(
  key: KeyMaterial,
  grants?: PluginHostOptions['grants'],
): Promise<{ host: PluginHost; tool: ToolDefinition }> {
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: key.publicKey }], grants })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'res')
  if (tool === undefined) throw new Error('the agent scope has no res tool')
  return { host, tool }
}

/** Connect the one trusted node with a description and wait for admission. */
async function connect(host: PluginHost, key: KeyMaterial, description: string): Promise<FakeNode> {
  const node = connectFakeNode({ url: host.url, keys: key, description })
  nodes.push(node)
  await node.welcome
  return node
}

type NodeRow = {
  name: string
  description_summary: string
  description_resource: string
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('node description projection', () => {
  it('lists the first non-empty line and the resource address, never the full text', async () => {
    const key = keypair()
    const { host, tool } = await serve(key)
    await connect(
      host,
      key,
      '\n  Linux host for Rust/Java; Nix installed  \nnetwork off by default\nno docker\n',
    )

    const all = (await tool.execute({ action: 'list', path: 'res://node' }, EXEC)) as {
      nodes: NodeRow[]
    }
    expect(all.nodes[0]).toMatchObject({
      name: 'alpha',
      description_summary: 'Linux host for Rust/Java; Nix installed',
      description_resource: 'res://node/alpha/description',
    })
    expect(JSON.stringify(all)).not.toContain('network off by default')

    const meta = (await tool.execute({ action: 'list', path: 'res://node/alpha/meta' }, EXEC)) as {
      nodes: NodeRow[]
    }
    expect(meta.nodes[0]).toMatchObject({
      description_summary: 'Linux host for Rust/Java; Nix installed',
      description_resource: 'res://node/alpha/description',
    })
    expect(JSON.stringify(meta)).not.toContain('no docker')
  })

  it('reports an empty summary for a node with no description', async () => {
    const key = keypair()
    const { host, tool } = await serve(key)
    await connect(host, key, '')

    const all = (await tool.execute({ action: 'list', path: 'res://node' }, EXEC)) as {
      nodes: NodeRow[]
    }
    expect(all.nodes[0]).toEqual(
      expect.objectContaining({
        description_summary: '',
        description_resource: 'res://node/alpha/description',
      }),
    )
  })

  it('cuts a long first line at 256 UTF-8 bytes without splitting a character', async () => {
    const key = keypair()
    const { host, tool } = await serve(key)
    // 250 ASCII bytes plus ten two-byte characters: the boundary lands inside
    // the run of `é`, so only three of them fit.
    const firstLine = `${'x'.repeat(250)}${'é'.repeat(10)}`
    await connect(host, key, firstLine)

    const all = (await tool.execute({ action: 'list', path: 'res://node' }, EXEC)) as {
      nodes: NodeRow[]
    }
    const summary = all.nodes[0]?.description_summary ?? ''
    expect(summary).toBe(`${'x'.repeat(250)}${'é'.repeat(3)}`)
    expect(Buffer.byteLength(summary, 'utf8')).toBe(256)
    expect(summary).not.toContain('\uFFFD')
  })

  it('lists and describes only nodes the caller was granted', async () => {
    const key = keypair()
    const { host, tool } = await serve(key, {})
    const node = await connect(host, key, 'alpha node')

    // The registry is local, but it is not the caller's to enumerate: without a
    // grant the listing is empty.
    const all = (await tool.execute({ action: 'list', path: 'res://node' }, EXEC)) as {
      nodes: NodeRow[]
    }
    expect(all.nodes).toEqual([])

    // One node's metadata and status are refused before the node is addressed.
    await expect(
      tool.execute({ action: 'list', path: 'res://node/alpha/meta' }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    await expect(
      tool.execute({ action: 'status', path: 'res://node/alpha/status' }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    expect(node.requests).toEqual([])
  })
})
