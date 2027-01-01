import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { MemoryRuntime } from '#arcanist/memory/runtime'

import { rpcFixture } from '../support/rpc.js'

import type { MemoryRequest } from 'legendlore'
import type { WorkspaceIdentityResult } from 'sigil'

import type { MemoryConfig } from '#arcanist/memory/runtime'
import type { MemoryBinding } from '#arcanist/ports/memory'

const remote = 'forge.example/Team/Repo'

interface Workspace extends MemoryBinding {
  readonly target: Extract<MemoryBinding['target'], { kind: 'workspace' }>
  readonly root: string
}

function workspace(name: string): Workspace {
  return {
    target: { kind: 'workspace', node: 'builder', workspace: name },
    nodeId: 'builder-id',
    root: `/work/${name}`,
    registration: `${name}-1`,
  }
}

async function setup(
  routes: Workspace[],
  probe: (name: string) => WorkspaceIdentityResult | Promise<WorkspaceIdentityResult>,
  settings: { readonly agent?: 'root' | 'child'; readonly config?: Partial<MemoryConfig> } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'grimoire-memory-context-'))
  const agentId = settings.agent ?? 'root'
  const signal = new AbortController().signal
  const access = new MemoryAgentAccessStore()
  access.registerRoot('root')
  await access.registerManaged('child', { permissions: {} })
  const memory = new MemoryRuntime(
    {
      access,
      isRoot: (id) => id === 'root',
      isNodeOnline: (id) => id === 'builder-id',
      arcanist: () => ({ checkMemory: () => {}, memoryTargets: () => routes }),
      rpc: rpcFixture((_node, _method, _params, options) => {
        const name = options?.binding?.workspace
        if (!name) throw new Error('expected a workspace identity probe')
        return probe(name)
      }),
    },
    directory,
    {
      projects: routes.map(({ target, root }) => ({
        node: target.node,
        path: root,
        project: target.workspace,
        remote,
      })),
      ...settings.config,
    },
  )
  memory.claim('root')
  memory.claim('child')
  return {
    execute: (route: Workspace, request: MemoryRequest) =>
      memory.execute({ ...route, agentId: 'root', signal, check: () => {} }, request),
    step: (firstText: string, parent = signal) =>
      memory.beforeStep(agentId, [{ user: true, partCount: 1, firstText }], parent),
    open: (route: Workspace) => memory.opened(agentId, route),
    compact: () => memory.compacted(agentId),
    role: (id: string) => memory.role(id),
    async close() {
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

describe('automatic memory admission', () => {
  it('reports the root as writer and every other Agent as reader', async () => {
    const fixture = await setup([workspace('repo')], () => ({ directory: 'repo', remote }))
    try {
      expect(fixture.role('root')).toBe('writer')
      expect(fixture.role('child')).toBe('reader')
    } finally {
      await fixture.close()
    }
  })

  it.each([
    {
      cause: 'a changed remote',
      reply: { directory: 'fast', remote: 'forge.example/Fork/Repo' },
      revoked: true,
    },
    {
      cause: 'an ambiguous remote',
      reply: { directory: 'fast', remote, ambiguous: true },
      revoked: true,
    },
    { cause: 'a different directory', reply: { directory: 'replaced', remote }, revoked: true },
    {
      cause: 'a redirected root',
      reply: new SigilError('precondition_failed', 'workspace root changed', {
        data: { reason: 'directory_changed' },
        delivery: 'answered',
      }),
      revoked: true,
    },
    {
      cause: 'a transport timeout',
      reply: new SigilError('timeout', 'identity probe timed out', { delivery: 'sent' }),
      revoked: false,
    },
  ])('isolates a delayed recall when a fresh probe sees $cause', async ({ reply, revoked }) => {
    const fast = workspace('fast')
    const slow = workspace('slow')
    const probing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let automatic = false
    let slowProbes = 0
    let intervene = false
    const fixture = await setup(
      [fast, slow],
      async (name) => {
        if (name === 'fast' && intervene) {
          if (reply instanceof SigilError) throw reply
          return reply
        }
        // Defer the delivery probe, not either of the checks before the search.
        if (name === 'slow' && automatic && ++slowProbes === 3) {
          probing.resolve()
          await resume.promise
        }
        return { directory: name, remote }
      },
      { agent: 'child' },
    )
    try {
      await fixture.execute(fast, { action: 'retain', text: 'orchard fast reference' })
      await fixture.execute(slow, { action: 'retain', text: 'orchard slow reference' })
      automatic = true
      const assembling = fixture.step('orchard')
      await probing.promise
      // Drain the other delivery probe's promise chain while this one is held.
      const settled = Promise.withResolvers<void>()
      setImmediate(settled.resolve)
      await settled.promise
      intervene = true
      await expect(fixture.execute(fast, { action: 'recall' })).rejects.toMatchObject({
        code: 'target_denied',
      })
      intervene = false
      resume.resolve()
      const delivered = await assembling
      expect(delivered).toContain('orchard slow reference')
      if (revoked) expect(delivered).not.toContain('orchard fast reference')
      else expect(delivered).toContain('orchard fast reference')
      expect((await fixture.execute(fast, { action: 'recall' })).items).toMatchObject([
        { text: 'orchard fast reference' },
      ])
    } finally {
      resume.resolve()
      await fixture.close()
    }
  })

  it('resumes the last admitted task after cancelling a workspace-open recall', async () => {
    const repo = workspace('repo')
    const probing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<WorkspaceIdentityResult>()
    const identity = { directory: 'repo', remote }
    let hold = false
    const fixture = await setup(
      [repo],
      () => {
        if (!hold) return identity
        hold = false
        probing.resolve()
        return resume.promise
      },
      { agent: 'child' },
    )
    try {
      await fixture.execute(repo, { action: 'retain', text: 'orchard approved reference' })
      await fixture.execute(repo, { action: 'retain', text: 'vineyard withdrawn reference' })
      expect(await fixture.step('orchard')).toContain('orchard approved reference')
      fixture.open(repo)
      hold = true
      const cancelled = new AbortController()
      const pending = fixture.step('vineyard', cancelled.signal)
      await probing.promise
      cancelled.abort()
      resume.resolve(identity)
      expect(await pending).toBeUndefined()
      fixture.compact()
      const refreshed = await fixture.step('continue')
      expect(refreshed).toContain('orchard approved reference')
      expect(refreshed).not.toContain('vineyard withdrawn reference')
      expect(await fixture.step('continue')).toContain('vineyard withdrawn reference')
    } finally {
      resume.resolve(identity)
      await fixture.close()
    }
  })
})
