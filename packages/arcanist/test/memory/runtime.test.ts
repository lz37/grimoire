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
    settings.config ?? {},
  )
  memory.claim('root')
  memory.claim('child')
  return {
    capabilities: memory.capabilities,
    execute: (route: Workspace, request: MemoryRequest) =>
      memory.execute({ ...route, agentId: 'root', signal, check: () => {} }, request),
    executeMany: (
      selected: readonly Workspace[],
      request: MemoryRequest,
      identities?: ReadonlyMap<string, string>,
    ) => {
      const first = selected[0]
      if (first === undefined) throw new Error('expected memory targets')
      return memory.execute(
        {
          ...first,
          bindings: selected,
          ...(identities === undefined ? {} : { identities }),
          agentId: 'root',
          signal,
          check: () => {},
        },
        request,
      )
    },
    prepare: (route: Workspace) => memory.prepare(route, 'root', signal),
    identity: (route: Workspace) => memory.identity(route, 'root'),
    prepareAs: (route: Workspace, agent: string) => memory.prepare(route, agent, signal),
    identityAs: (route: Workspace, agent: string) => memory.identity(route, agent),
    availableAs: (route: Workspace, agent: string) => memory.available(route, agent),
    async step(firstText: string, parent = signal) {
      const messages = [{ user: true, partCount: 1, firstText }]
      const attempt = await memory.beforeStep(agentId, messages, parent)
      attempt?.settle(!parent.aborted)
      if (!parent.aborted) memory.rememberTask(agentId, messages)
      return attempt?.fragment?.text
    },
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
      reply: { directory: 'fast', remote: 'forge.example/Fork/fast' },
      fresh: 'empty',
    },
    {
      cause: 'an ambiguous remote',
      reply: { directory: 'fast', remote: 'forge.example/Team/fast', ambiguous: true },
      fresh: 'denied',
    },
    {
      cause: 'a different directory',
      reply: { directory: 'replaced', remote: 'forge.example/Team/fast' },
      fresh: 'record',
    },
    {
      cause: 'a redirected root',
      reply: new SigilError('precondition_failed', 'workspace root changed', {
        data: { reason: 'directory_changed' },
        delivery: 'answered',
      }),
      fresh: 'denied',
    },
    {
      cause: 'a transport timeout',
      reply: new SigilError('timeout', 'identity probe timed out', { delivery: 'sent' }),
      fresh: 'denied',
    },
  ])('isolates a delayed recall when a fresh probe sees $cause', async ({ reply, fresh }) => {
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
        return { directory: name, remote: `forge.example/Team/${name}` }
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
      const next = fixture.execute(fast, { action: 'recall' })
      if (fresh === 'denied') {
        await expect(next).rejects.toMatchObject({ code: 'target_denied' })
      } else {
        const value = await next
        expect(value.items ?? []).toEqual(
          fresh === 'empty' ? [] : [expect.objectContaining({ text: 'orchard fast reference' })],
        )
      }
      resume.resolve()
      const delivered = await assembling
      expect(delivered).toContain('orchard slow reference')
      expect(delivered).not.toContain('orchard fast reference')
      intervene = false
      expect((await fixture.execute(fast, { action: 'recall' })).items).toMatchObject([
        { text: 'orchard fast reference' },
      ])
    } finally {
      resume.resolve()
      await fixture.close()
    }
  })

  it('combines multiple targets into one canonical space and reports partial any reads', async () => {
    const fast = workspace('fast')
    const slow = workspace('slow')
    let ambiguous = false
    const fixture = await setup([fast, slow], (name) => {
      if (name === 'slow' && ambiguous) {
        return { directory: name, remote: `forge.example/Team/${name}`, ambiguous: true }
      }
      return { directory: name, remote: `forge.example/Team/${name}` }
    })
    try {
      expect(fixture.capabilities).toEqual({ sourceDelete: false })
      await fixture.executeMany([fast, slow], { action: 'retain', text: 'orchard shared note' })
      expect((await fixture.executeMany([fast, slow], { action: 'recall' })).items).toMatchObject([
        { text: 'orchard shared note' },
      ])
      expect((await fixture.execute(fast, { action: 'recall' })).items).toMatchObject([
        { text: 'orchard shared note' },
      ])
      expect((await fixture.execute(slow, { action: 'recall' })).items).toMatchObject([
        { text: 'orchard shared note' },
      ])

      expect(fixture.availableAs(fast, 'root')).toBe(false)
      const fastIdentity = fixture.identity(fast)
      const slowIdentity = fixture.identity(slow)
      if (!fastIdentity || !slowIdentity) throw new Error('expected both identities')
      ambiguous = true
      const partial = await fixture.executeMany([fast, slow], { action: 'recall' })
      expect(partial).toMatchObject({
        status: 'partial',
        items: [expect.objectContaining({ text: 'orchard shared note' })],
      })
      expect(partial.note).toContain('1 of 2')
      const pinned = new Map([['ws:fast', fastIdentity]])
      expect(await fixture.executeMany([fast, slow], { action: 'recall' }, pinned)).toEqual(partial)
      pinned.set('ws:slow', slowIdentity)
      await expect(
        fixture.executeMany([fast, slow], { action: 'recall' }, pinned),
      ).rejects.toMatchObject({ code: 'target_denied' })
      await expect(
        fixture.executeMany([fast, slow], { action: 'recall', match: 'all' }),
      ).rejects.toMatchObject({ code: 'target_denied' })
      await expect(
        fixture.executeMany([fast, slow], { action: 'retain', text: 'must not split' }),
      ).rejects.toMatchObject({ code: 'target_denied' })
    } finally {
      await fixture.close()
    }
  })

  it('rejects a call pinned to an identity that changed and verifies every target', async () => {
    const fast = workspace('fast')
    const slow = workspace('slow')
    let fastReply = { directory: 'fast', remote: 'forge.example/Team/fast' }
    let slowReply = { directory: 'slow', remote: 'forge.example/Team/slow' }
    const fixture = await setup([fast, slow], (name) => (name === 'fast' ? fastReply : slowReply))
    try {
      expect(await fixture.prepare(fast)).toBe(true)
      expect(await fixture.prepare(slow)).toBe(true)
      const fastToken = fixture.identity(fast)
      const slowToken = fixture.identity(slow)
      if (fastToken === undefined || slowToken === undefined) {
        throw new Error('expected cached identity tokens')
      }
      const pinned = new Map([
        ['ws:fast', fastToken],
        ['ws:slow', slowToken],
      ])
      fastReply = { directory: 'fast', remote: 'forge.example/Fork/fast' }
      await expect(
        fixture.executeMany([fast, slow], { action: 'recall' }, pinned),
      ).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'memory_binding_changed' },
      })
      expect(await fixture.prepare(fast)).toBe(true)
      const refreshed = fixture.identity(fast)
      expect(refreshed).not.toBe(fastToken)
      const current = new Map([
        ['ws:fast', refreshed!],
        ['ws:slow', slowToken],
      ])
      expect(
        (await fixture.executeMany([fast, slow], { action: 'recall' }, current)).status,
      ).toBeUndefined()
      slowReply = { directory: 'replaced', remote: 'forge.example/Team/slow' }
      await expect(
        fixture.executeMany([fast, slow], { action: 'recall', match: 'any' }, current),
      ).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'memory_binding_changed' },
      })
    } finally {
      await fixture.close()
    }
  })

  it('invalidates stale cached identities in other sessions when one observes a changed project', async () => {
    const repo = workspace('repo')
    let projectRemote = 'forge.example/Team/Repo'
    const fixture = await setup([repo], () => ({ directory: 'repo', remote: projectRemote }))
    try {
      expect(await fixture.prepareAs(repo, 'root')).toBe(true)
      expect(await fixture.prepareAs(repo, 'child')).toBe(true)
      const rootToken = fixture.identityAs(repo, 'root')
      const childToken = fixture.identityAs(repo, 'child')
      if (rootToken === undefined || childToken === undefined) {
        throw new Error('expected cached identities')
      }
      expect(childToken).toBe(rootToken)

      projectRemote = 'forge.example/Fork/Repo'
      expect(await fixture.prepareAs(repo, 'root')).toBe(true)
      const fresh = fixture.identityAs(repo, 'root')
      expect(fresh).not.toBe(rootToken)
      expect(fixture.identityAs(repo, 'child')).toBeUndefined()
      expect(fixture.availableAs(repo, 'child')).toBe(false)
      expect(await fixture.prepareAs(repo, 'child')).toBe(true)
      expect(fixture.identityAs(repo, 'child')).toBe(fresh)
    } finally {
      await fixture.close()
    }
  })

  it('keeps a successful target cached when another target fails verification', async () => {
    const fast = workspace('fast')
    const slow = workspace('slow')
    let failVerify = false
    let slowProbes = 0
    const fixture = await setup([fast, slow], (name) => {
      if (name === 'slow' && failVerify && ++slowProbes === 2) {
        return { directory: 'slow', remote: 'forge.example/Team/slow', ambiguous: true }
      }
      return { directory: name, remote: `forge.example/Team/${name}` }
    })
    try {
      expect(await fixture.prepareAs(fast, 'root')).toBe(true)
      expect(await fixture.prepareAs(slow, 'root')).toBe(true)
      const fastToken = fixture.identityAs(fast, 'root')
      if (fastToken === undefined) throw new Error('expected cached identity')
      failVerify = true
      await expect(fixture.executeMany([fast, slow], { action: 'recall' })).rejects.toMatchObject({
        code: 'target_denied',
      })
      expect(fixture.identityAs(fast, 'root')).toBe(fastToken)
      expect(fixture.availableAs(fast, 'root')).toBe(true)
      expect(fixture.identityAs(slow, 'root')).toBeUndefined()
      expect(fixture.availableAs(slow, 'root')).toBe(false)
    } finally {
      await fixture.close()
    }
  })

  it('exposes external source deletion capability from provider configuration', async () => {
    const repo = workspace('repo')
    const external = await setup([repo], () => ({ directory: 'repo', remote }), {
      config: { provider: 'hindsight', options: {} },
    })
    try {
      expect(external.capabilities).toEqual({ sourceDelete: true })
    } finally {
      await external.close()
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
