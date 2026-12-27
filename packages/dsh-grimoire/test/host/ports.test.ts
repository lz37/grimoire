import { MemoryAgentAccessStore, ProgramSession, createArcanist, programValue } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { buildPorts } from '#dsh-grimoire/host/ports'
import { createAgentWorkspaceReleaser } from '#dsh-grimoire/host/release'
import { GLOBAL_FILES_DOMAIN, GLOBAL_FILES_TABLE } from '#dsh-grimoire/storage/global'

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

function portsOf(hub: SigilHub, releases: AgentWorkspaceReleaser, ctx: Context = {} as Context) {
  return buildPorts(ctx, hub, {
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

/** A context with one open global files table over the given records. */
function contextWithGlobal(records: Map<string, unknown>): Context {
  const table = {
    get: (key: string) => records.get(key),
    entries: () => records.entries(),
    put: async (key: string, value: unknown) => {
      records.set(key, value)
    },
    delete: async (key: string) => records.delete(key),
  }
  return {
    get: (service: string) =>
      service === 'storageDomain'
        ? {
            get: (domain: string) =>
              domain === GLOBAL_FILES_DOMAIN
                ? {
                    table: (name: string) => (name === GLOBAL_FILES_TABLE ? table : undefined),
                  }
                : undefined,
          }
        : undefined,
  } as unknown as Context
}

describe('global deletion', () => {
  it('refuses an unobserved or changed skill manifest through the SDK', async () => {
    const manifest = 'skills/report/SKILL.md'
    const records = new Map<string, unknown>([
      [manifest, { body: 'original', updatedAt: 5 }],
      ['skills/other/SKILL.md', { body: 'other', updatedAt: 7 }],
    ])
    const { hub } = hubOf(async () => ({ agent: 'agent-1', workspaces: [] }))
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const ports = portsOf(hub, releases, contextWithGlobal(records))
    const access = new MemoryAgentAccessStore()
    access.registerRoot('agent-1')
    const session = new ProgramSession(createArcanist({ ...ports, access }))
    const call = {
      agentId: 'agent-1',
      signal: new AbortController().signal,
      log: () => {},
      program: { maxBytes: 4_096 },
    }
    const run = (method: string, path: string) =>
      session
        .invoke(call, { handle: 1, target: 'global', method, args: { path } })
        .then(programValue)

    await expect(run('fs.rm', 'skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: manifest },
    })
    await expect(run('fs.readFile', manifest)).resolves.toBe('original')
    await ports.global.write(manifest, 'replacement', '5')
    await expect(run('fs.rm', 'skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    await expect(run('fs.readFile', manifest)).resolves.toBe('replacement')
    await expect(run('fs.rm', 'skills/report')).resolves.toEqual({
      file: 'skills/report',
      deleted: true,
    })
    expect(records.has(manifest)).toBe(false)
    expect(records.get('skills/other/SKILL.md')).toEqual({ body: 'other', updatedAt: 7 })
  })

  it('removes a skill directory’s real key so a guarded create can follow', async () => {
    const records = new Map<string, unknown>([
      ['skills/report/SKILL.md', { body: 'old report', updatedAt: 5 }],
      ['skills/other/SKILL.md', { body: 'other', updatedAt: 7 }],
    ])
    const { hub } = hubOf(async () => ({ agent: 'agent-1', workspaces: [] }))
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const ports = portsOf(hub, releases, contextWithGlobal(records))
    const access = new MemoryAgentAccessStore()
    access.registerRoot('agent-1')
    const arcanist = createArcanist({ ...ports, access })
    const remove = arcanist.toolSpecs.find((spec) => spec.name === 'delete')
    if (remove === undefined) throw new Error('missing delete tool')
    const outcome = await remove.execute(
      { target: 'global', path: 'skills/report' },
      arcanist.contextFor({
        agentId: 'agent-1',
        signal: new AbortController().signal,
        log: () => {},
      }),
    )

    expect(outcome.isError).toBeUndefined()
    expect(records.has('skills/report/SKILL.md')).toBe(false)
    expect(records.has('skills/other/SKILL.md')).toBe(true)

    const created = await ports.global.write('skills/report/SKILL.md', 'fresh report', null)
    expect(records.get('skills/report/SKILL.md')).toEqual({
      body: 'fresh report',
      updatedAt: created.updatedAt,
    })
  })
})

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

  it('rechecks the grant after a blocking release and before sending the open', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub, routed } = hubOf(() => answer.promise)
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const ports = portsOf(hub, releases)
    void releases.release('agent-1')
    let allowed = true
    const opening = ports.rpc.request(
      'alpha',
      'workspace.open',
      { path: '/srv/proj' },
      {
        agent: 'agent-1',
        beforeSend() {
          if (!allowed) throw new Error('revoked')
        },
      },
    )
    allowed = false
    answer.resolve({ agent: 'agent-1', workspaces: [] })
    await expect(opening).rejects.toThrow('revoked')
    expect(routed.map((call) => call.method)).toEqual(['workspace.release'])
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
