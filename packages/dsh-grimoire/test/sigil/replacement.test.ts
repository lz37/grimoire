import { connectFakeNode, keypair } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { executeTool, startPlugin, toolExecution } from '../support/plugin.js'

import type { FakeNode, KeyMaterial } from 'sigil/testing'

import type { PluginHost } from '../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

function connect(host: PluginHost, keys: KeyMaterial, nodeId: string): FakeNode {
  const node = connectFakeNode({
    url: host.url,
    keys,
    nodeId,
    name: 'self-reported-name',
  })
  nodes.push(node)
  return node
}

/** Wait until the registry reports the node offline, read through the model's tool. */
async function waitOffline(host: PluginHost, agentId: string): Promise<void> {
  const tool = host.tool(agentId, 'node_info')
  expect(tool).toBeDefined()
  const exec = toolExecution({ id: agentId })
  await vi.waitFor(async () => {
    const outcome = await executeTool<{ readonly online: boolean }>(
      tool!,
      { target: 'node:workstation' },
      exec,
    )
    expect(outcome.isError).toBe(false)
    expect(outcome.value.online).toBe(false)
  })
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('node identity replacement notifications', () => {
  it('appends the old and new identity to every live Agent exactly once', async () => {
    const keys = keypair()
    const host = await startPlugin({
      trusted: [{ name: 'workstation', key: keys.publicKey }],
    })
    hosts.push(host)
    const firstAgent = host.createAgent('agent-1')
    const secondAgent = host.createAgent('agent-2')
    const disposedAgent = host.createAgent('agent-3')
    host.disposeAgent(disposedAgent.id)

    const first = connect(host, keys, 'node-1')
    await first.welcome
    expect(firstAgent.injected).toHaveLength(0)
    expect(secondAgent.injected).toHaveLength(0)
    first.close()
    await first.closed
    await waitOffline(host, firstAgent.id)

    const second = connect(host, keys, 'node-2')
    await second.welcome

    const text =
      "Node workstation replaced: node_id node-1 -> node-2. Re-check this node's status and workspace list before continuing."
    for (const agent of [firstAgent, secondAgent]) {
      expect(agent.injected).toHaveLength(1)
      expect(agent.injected[0]).toMatchObject({
        role: 'user',
        source: { kind: 'grimoire-notice', form: 'notice' },
        content: [{ type: 'text', text }],
      })
    }
    expect(disposedAgent.injected).toHaveLength(0)
  })
})
