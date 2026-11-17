import { describe, expect, it } from 'vitest'

import { buildPorts } from '#dsh-grimoire/host/ports'
import { createAgentWorkspaceReleaser } from '#dsh-grimoire/host/release'

import type { Context } from '@deepseek-ai/cordis'
import type { AgentAccessStore } from 'arcanist'
import type { SigilHub, WorkspaceReleaseResult } from 'sigil'

import type { AgentWorkspaceReleaser } from '#dsh-grimoire/host/release'

interface Routed {
  readonly node: string
  readonly method: string
}

/**
 * A hub double that answers one release behind a gate and records every frame
 * that actually left the host.
 */
function hubOf(answer: () => Promise<WorkspaceReleaseResult>): {
  readonly hub: SigilHub
  readonly routed: Routed[]
} {
  const routed: Routed[] = []
  const row = { node_id: 'id-alpha', name: 'alpha', status: 'online' as const }
  const hub = {
    registry: {
      list: () => [row],
      get: (nodeId: string) => (nodeId === row.node_id ? row : undefined),
      findByName: (name: string) => (name === row.name ? row : undefined),
    },
    async request(node: string, method: string) {
      routed.push({ node, method })
      if (method === 'workspace.release') return await answer()
      return { name: 'proj', path: '/srv/proj', status: 'open', mcp: [], lsp: [] }
    },
  } as unknown as SigilHub
  return { hub, routed }
}

function portsOf(hub: SigilHub, releases: AgentWorkspaceReleaser) {
  return buildPorts({} as Context, hub, {
    access: {} as AgentAccessStore,
    formatOnWrite: false,
    releases,
    // The lease gate never asks this test to wait for anything.
    wait: {
      async settle() {
        return {
          jobs: [],
          subagents: [],
          pendingJobs: [],
          pendingSubagents: [],
          outcome: 'ready' as const,
        }
      },
    },
  })
}

describe('workspace.open lease gate', () => {
  it('does not let an Agent open overtake its pending release', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub, routed } = hubOf(async () => await answer.promise)
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const ports = portsOf(hub, releases)

    void releases.release('agent-1')
    const opening = ports.rpc.request(
      'alpha',
      'workspace.open',
      { path: '/srv/proj' },
      { agent: 'agent-1' },
    )
    await Promise.resolve()
    // The open has not been routed while its release is unanswered: a node that
    // saw the open first would have its lease dropped by the answer.
    expect(routed.map((call) => call.method)).toEqual(['workspace.release'])

    answer.resolve({ agent: 'agent-1', workspaces: [] })
    await opening
    expect(routed.map((call) => call.method)).toEqual(['workspace.release', 'workspace.open'])
  })

  it('leaves other methods and unlabelled opens alone', async () => {
    const { hub, routed } = hubOf(async () => ({ agent: 'agent-1', workspaces: [] }))
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const ports = portsOf(hub, releases)

    // No disposal has happened, so an open is routed immediately — the gate is
    // a pending-release fact, not a permanent serialization of every open.
    await ports.rpc.request('alpha', 'workspace.open', { path: '/srv/proj' }, { agent: 'agent-1' })
    await ports.rpc.request('alpha', 'workspace.list', {})
    expect(routed.map((call) => call.method)).toEqual(['workspace.open', 'workspace.list'])
  })
})
