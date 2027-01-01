import { Context } from '@deepseek-ai/cordis'
import { MemoryAgentAccessStore, ProgramSession, createArcanist, programValue } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { buildPorts } from '#dsh-grimoire/host/ports'
import { createAgentWorkspaceReleaser } from '#dsh-grimoire/host/release'
import { GLOBAL_FILES_DOMAIN, GLOBAL_FILES_TABLE } from '#dsh-grimoire/storage/global'

import { unusedWait } from './wait-fixture.js'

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
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hub double implements only the registry and request surface these tests read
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

function portsOf(hub: SigilHub, releases: AgentWorkspaceReleaser, ctx: Context = new Context()) {
  return buildPorts(ctx, hub, {
    access: new MemoryAgentAccessStore(),
    formatOnWrite: false,
    releases,
    wait: unusedWait,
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
    deleteMany: async (keys: readonly string[]) => {
      let count = 0
      for (const key of new Set(keys)) {
        if (records.delete(key)) count += 1
      }
      return count
    },
  }
  const ctx = new Context()
  ctx.provide('storageDomain', {
    get: (domain: string) =>
      domain === GLOBAL_FILES_DOMAIN
        ? {
            table: (name: string) => (name === GLOBAL_FILES_TABLE ? table : undefined),
          }
        : undefined,
  })
  return ctx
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

  it('refuses a skill removal with a changed or added attachment and keeps every member', async () => {
    const manifest = 'skills/report/SKILL.md'
    const guide = 'skills/report/references/guide.md'
    const added = 'skills/report/templates/new.md'
    const records = new Map<string, unknown>([
      [manifest, { body: 'report', updatedAt: 5 }],
      [guide, { body: 'guide', updatedAt: 6 }],
      ['skills/report-extra/SKILL.md', { body: 'sibling', updatedAt: 8 }],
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

    await expect(run('fs.readFile', manifest)).resolves.toBe('report')
    await expect(run('fs.readFile', guide)).resolves.toBe('guide')
    const addedWrite = await ports.global.write(added, 'new')
    expect(addedWrite.updatedAt).toEqual(expect.any(Number))
    await expect(run('fs.rm', 'skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: added },
    })
    expect(records.has(manifest)).toBe(true)
    expect(records.has(guide)).toBe(true)
    expect(records.has(added)).toBe(true)

    await ports.global.delete(added)
    await ports.global.write(guide, 'changed', '6')
    await expect(run('fs.rm', 'skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version', path: guide },
    })
    expect(records.has(manifest)).toBe(true)
    expect(records.has(guide)).toBe(true)

    await expect(run('fs.readFile', guide)).resolves.toBe('changed')
    await expect(run('fs.rm', 'skills/report')).resolves.toEqual({
      file: 'skills/report',
      deleted: true,
    })
    expect(records.has(manifest)).toBe(false)
    expect(records.has(guide)).toBe(false)
    expect(records.get('skills/report-extra/SKILL.md')).toEqual({
      body: 'sibling',
      updatedAt: 8,
    })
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

  it('keeps a replacement MCP consumer behind the previous session release even without a lease', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub, routed } = hubOf(() => answer.promise)
    const releases = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const port = portsOf(hub, releases)
    const usage: string[] = []
    releases.onUsageReleased((agent, node) => usage.push(`${agent}@${node}`))
    void releases.release('restored')
    const pending = port.rpc.request(
      'alpha',
      'mcp.call',
      { server: 'shared' },
      { agent: 'restored' },
    )
    await port.rpc.request('alpha', 'mcp.call', { server: 'other' }, { agent: 'other' })
    expect(routed.map(({ method }) => method)).toEqual(['workspace.release', 'mcp.call'])
    expect(usage).toEqual([])
    answer.resolve({ agent: 'restored', workspaces: [] })
    await pending
    expect(routed.map(({ method }) => method)).toEqual([
      'workspace.release',
      'mcp.call',
      'mcp.call',
    ])
    expect(usage).toEqual(['restored@id-alpha'])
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
