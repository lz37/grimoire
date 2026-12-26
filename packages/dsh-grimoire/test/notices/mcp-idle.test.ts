import { NOTIFY_MCP_IDLE_STOPPED } from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import {
  MCP_IDLE_STOPPED_LABEL,
  asMcpIdleStop,
  deliverMcpIdleStopped,
  mcpIdleStoppedText,
} from '#dsh-grimoire/notices/mcp-idle'

import { startPlugin } from '../support/plugin.js'

import type { NodeNotice } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { McpIdleStop } from '#dsh-grimoire/notices/mcp-idle'

import type { PluginHost } from '../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** One notice with an arbitrary payload, as a socket would deliver it. */
function notice(kind: string, data: unknown): NodeNotice {
  return { type: 'notify', kind, data }
}

const RECLAIM: McpIdleStop = { workspace: 'proj', server: 'docs', idleMs: 900_000 }

/**
 * `mcp_idle_stopped` notices: what the plugin does with the one frame a node
 * sends when it reclaims an MCP server nobody used.
 *
 * The unit cases pin the two halves separately — reading the payload, and
 * choosing the audience — so a malformed payload never becomes a sentence. The
 * plugin case runs the real `apply` over a real socket: a fake node sends the
 * notice, and the assertions are what the agents actually received.
 */
describe('reading an idle-stop payload', () => {
  it('accepts the payload the node writes', () => {
    expect(
      asMcpIdleStop(
        notice(NOTIFY_MCP_IDLE_STOPPED, { workspace: 'proj', server: 'docs', idle_ms: 900_000 }),
      ),
    ).toEqual(RECLAIM)
  })

  it('drops kinds and payloads it cannot render', () => {
    const unknownKind = notice('mcp_restarted_elsewhere', {
      workspace: 'proj',
      server: 'docs',
      idle_ms: 1,
    })
    expect(asMcpIdleStop(unknownKind)).toBeUndefined()
    expect(asMcpIdleStop(notice(NOTIFY_MCP_IDLE_STOPPED, null))).toBeUndefined()
    expect(asMcpIdleStop(notice(NOTIFY_MCP_IDLE_STOPPED, []))).toBeUndefined()
    // Each required field, missing or of the wrong type, is a payload this build
    // cannot describe honestly.
    for (const data of [
      { server: 'docs', idle_ms: 1 },
      { workspace: 'proj', idle_ms: 1 },
      { workspace: 'proj', server: 'docs' },
      { workspace: '', server: 'docs', idle_ms: 1 },
      { workspace: 'proj', server: 7, idle_ms: 1 },
      { workspace: 'proj', server: 'docs', idle_ms: -1 },
      { workspace: 'proj', server: 'docs', idle_ms: 1.5 },
    ]) {
      expect(asMcpIdleStop(notice(NOTIFY_MCP_IDLE_STOPPED, data)), JSON.stringify(data)).toBe(
        undefined,
      )
    }
  })

  it('labels the message and names the exact action that undoes it', () => {
    const text = mcpIdleStoppedText('alpha', RECLAIM)
    expect(text.startsWith(`${MCP_IDLE_STOPPED_LABEL} `)).toBe(true)
    expect(text).toContain('"docs"')
    expect(text).toContain('"proj"')
    expect(text).toContain('900000 ms')
    expect(text).toContain('node alpha stopped MCP server "docs" in workspace "proj"')
    expect(text).toContain(
      'call `mcp_reload { target: "ws:proj", server: "docs", timeout: 60000 }`',
    )
    expect(text).toContain('`ws_ls`')
    expect(text).toContain('`ws_open { target: "node:alpha", path: "..." }`')
  })
})

describe('choosing the audience', () => {
  it('delivers once to every live agent', () => {
    const received: Array<{ id: string; text: string }> = []
    const delivered = deliverMcpIdleStopped({
      agents: [{ id: 'agent-1' }, { id: 'agent-2' }, { id: 'agent-3' }],
      node: 'alpha',
      stop: RECLAIM,
      inject: (agentId, text) => {
        received.push({ id: agentId, text })
        return true
      },
    })
    expect(delivered).toEqual(['agent-1', 'agent-2', 'agent-3'])
    expect(received).toHaveLength(3)
    expect(received[0]?.text).toBe(mcpIdleStoppedText('alpha', RECLAIM))
  })

  it('reports nobody when the agent is already gone', () => {
    const delivered = deliverMcpIdleStopped({
      agents: [{ id: 'agent-1' }],
      node: 'alpha',
      stop: RECLAIM,
      inject: () => false,
    })
    expect(delivered).toEqual([])
  })
})

describe('a notice over a live link', () => {
  it('injects one labelled message into every live agent, once per reclaim', async () => {
    const keys = keypair()
    const host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
    })
    hosts.push(host)
    const covered = host.createAgent('agent-1')
    const other = host.createAgent('agent-2')

    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'self-reported' })
    nodes.push(node)
    await node.welcome

    node.send(
      notice(NOTIFY_MCP_IDLE_STOPPED, { workspace: 'proj', server: 'docs', idle_ms: 900_000 }),
    )
    await waitFor(() => covered.injected.length === 1)
    expect(covered.injected[0]).toMatchObject({
      role: 'user',
      source: { kind: 'grimoire-notice', form: 'notice' },
    })
    expect(covered.injected[0]?.content).toEqual([
      { type: 'text', text: mcpIdleStoppedText('alpha', RECLAIM) },
    ])
    expect(other.injected).toHaveLength(1)
    expect(other.injected[0]?.content).toEqual([
      { type: 'text', text: mcpIdleStoppedText('alpha', RECLAIM) },
    ])

    // A second reclaimed server is a second notice: the frame is the once-only
    // mark, so nothing here is deduplicated by content.
    node.send(
      notice(NOTIFY_MCP_IDLE_STOPPED, { workspace: 'proj', server: 'search', idle_ms: 60_000 }),
    )
    await waitFor(() => covered.injected.length === 2)
    expect(covered.injected[1]?.content).toEqual([
      {
        type: 'text',
        text: mcpIdleStoppedText('alpha', {
          workspace: 'proj',
          server: 'search',
          idleMs: 60_000,
        }),
      },
    ])
    expect(other.injected).toHaveLength(2)
  })

  it('ignores a notice whose payload this build cannot read', async () => {
    const keys = keypair()
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    const agent = host.createAgent('agent-1')

    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'self-reported' })
    nodes.push(node)
    await node.welcome

    node.send(notice(NOTIFY_MCP_IDLE_STOPPED, { server: 'docs' }))
    node.send(notice('mcp_something_new', { anything: true }))
    // A later, well-formed reclaim proves the two were processed and dropped
    // rather than queued behind them.
    node.send(
      notice(NOTIFY_MCP_IDLE_STOPPED, { workspace: 'proj', server: 'docs', idle_ms: 5_000 }),
    )
    await waitFor(() => agent.injected.length === 1)
    expect(agent.injected[0]?.content).toEqual([
      {
        type: 'text',
        text: mcpIdleStoppedText('alpha', { workspace: 'proj', server: 'docs', idleMs: 5_000 }),
      },
    ])
  })
})
