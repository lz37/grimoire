import {
  buildSessionHeader,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { evaluateTarget, parseTarget, requireAgentAccess } from 'arcanist'
import { keypair } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { managedStorage } from './support/agent-storage.js'
import { asHostAgent, startPlugin, toolExecution } from './support/plugin.js'
import { sessionFixture } from './support/session.js'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

import type { GrimoireHost } from '#dsh-grimoire/contract'
import type { AgentAccessRecord } from '#dsh-grimoire/storage/agents'

import type { PluginHost, PluginHostOptions } from './support/plugin.js'

const hosts: PluginHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- hosts share the process-global plugin surface and close in order
    await host.close()
  }
})

async function serve(services?: PluginHostOptions['services']): Promise<{
  host: PluginHost
  grimoire: GrimoireHost
}> {
  const keys = keypair()
  const host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    ...(services === undefined ? {} : { services }),
  })
  hosts.push(host)
  const grimoire = getGrimoireHost()
  if (grimoire === undefined) throw new Error('plugin did not publish its host')
  return { host, grimoire }
}

function accessFor(grimoire: GrimoireHost, agentId: string) {
  return grimoire.contextFor({
    agentId,
    signal: new AbortController().signal,
    deadlineMs: 1000,
    log: () => {},
  }).access
}

function expectMissing(grimoire: GrimoireHost, agentId: string): void {
  let failure: unknown
  try {
    requireAgentAccess(accessFor(grimoire, agentId), agentId)
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({
    code: 'target_denied',
    data: { reason: 'agent_record_missing' },
  })
}

describe('host Agent access classification', () => {
  it('keeps roots unrestricted and never promotes a managed or resumed child', async () => {
    const { host, grimoire } = await serve()
    host.createAgent('root')
    const root = requireAgentAccess(accessFor(grimoire, 'root'), 'root')
    expect(evaluateTarget(root.permissions, { kind: 'global' })).toBe('allow')
    expect(evaluateTarget(root.permissions, { kind: 'node', node: 'any' })).toBe('allow')

    host.createAgent('child', { origin: 'subagent' })
    host.createAgent('resumed-child', { origin: 'subagent' })
    expectMissing(grimoire, 'child')
    expectMissing(grimoire, 'resumed-child')

    host.disposeAgent('root')
    expectMissing(grimoire, 'root')
    host.createAgent('root', { origin: 'subagent' })
    expectMissing(grimoire, 'root')

    host.disposeAgent('child')
    expectMissing(grimoire, 'child')
  })

  it('does not release a replacement root when an old instance is disposed', async () => {
    const { host, grimoire } = await serve()
    const old = host.createAgent('root')
    host.disposeAgent(old.id)
    const current = host.createAgent(old.id)
    host.events.emit('agent/disposed', { agent: asHostAgent(old) })
    const access = requireAgentAccess(accessFor(grimoire, current.id), current.id)
    expect(evaluateTarget(access.permissions, { kind: 'global' })).toBe('allow')
  })

  it('denies a restored child with its own descriptor but not an ordinary fork of it', async () => {
    const { host, grimoire } = await serve()
    const childId = SessionId('restored-child')
    const forkId = SessionId('ordinary-fork')
    const history: SessionEvent[] = [
      { type: 'session/end-seed', seq: SessionSeq(0), time: 0, data: { inherited: true } },
      {
        type: 'subagent/descriptor',
        seq: SessionSeq(1),
        time: 0,
        data: {
          version: SUBAGENT_DESCRIPTOR_VERSION,
          mode: 'continuable',
          provider: 'local',
          label: 'Check restoration',
        },
      },
    ]
    const fork = sessionFixture(buildSessionHeader(forkId, { createdAt: 0, isSeeded: true }), {
      seed: history,
      inheritedEventCount: SessionLogOffset(history.length),
    })
    const restored = sessionFixture(buildSessionHeader(childId, { createdAt: 0, isSeeded: true }), {
      mode: 'restore',
      seed: history,
      inheritedEventCount: SessionLogOffset(0),
    })

    host.createAgent(childId, { session: restored })
    host.createAgent(forkId, { session: fork })

    expectMissing(grimoire, childId)
    expect(host.tool(childId, 'recall')?.name).toBe('recall')
    expect(host.tool(childId, 'retain')).toBeUndefined()
    const access = requireAgentAccess(accessFor(grimoire, forkId), forkId)
    expect(evaluateTarget(access.permissions, { kind: 'global' })).toBe('allow')
    expect(host.tool(forkId, 'retain')?.name).toBe('retain')
  })

  it('disposes the instance but restores its original managed grant after the host restarts', async () => {
    const childId = SessionId('managed')
    const row: AgentAccessRecord = {
      permissions: { allow: ['node:alpha'] },
      defaultTarget: 'node:alpha',
    }
    const records = new Map([[String(childId), row]])
    const firstStorage = managedStorage(records)
    const first = await serve({ storageDomain: firstStorage.storageDomain })
    await firstStorage.attached
    first.host.createAgent(childId, { origin: 'subagent' })
    expect(accessFor(first.grimoire, childId)?.defaultTarget).toEqual(parseTarget('node:alpha'))
    first.host.disposeAgent(childId)
    expect(records.get(childId)).toEqual(row)
    await first.host.close()
    hosts.pop()

    const reopenedStorage = managedStorage(records)
    const reopened = await serve({ storageDomain: reopenedStorage.storageDomain })
    await reopenedStorage.attached
    reopened.host.createAgent(childId, {
      session: sessionFixture(buildSessionHeader(childId, { origin: 'subagent' }), {
        mode: 'restore',
      }),
    })
    const access = requireAgentAccess(accessFor(reopened.grimoire, childId), childId)
    expect(access.defaultTarget).toEqual(parseTarget('node:alpha'))
    expect(evaluateTarget(access.permissions, parseTarget('node:alpha'))).toBe('allow')
    expect(evaluateTarget(access.permissions, parseTarget('node:beta'))).toBe('deny')
    expect(reopened.host.tool(childId, 'retain')).toBeUndefined()
  })
})

const DELEGATION = {
  description: 'review access',
  prompt: 'review the repository',
  permissions: {},
}

describe('durable delegation during host unload', () => {
  it('finishes a pending write and removes only its row before detaching the access store', async () => {
    const existing = { permissions: { allow: ['node:alpha'] }, defaultTarget: 'node:alpha' }
    const records = new Map<string, AgentAccessRecord>([['existing', existing]])
    const writing = Promise.withResolvers<string>()
    const persisted = Promise.withResolvers<void>()
    const { storageDomain, attached, changes } = managedStorage(records, {
      beforePut: (id) => {
        writing.resolve(id)
        return persisted.promise
      },
    })
    const startActivation = vi.fn(async () => {
      throw new Error('unloading must prevent startup')
    })
    const { host, grimoire } = await serve({
      storageDomain,
      subagents: { ...providers(), startActivation },
    })
    await attached
    const parent = host.createAgent('parent')
    const tool = host.tool(parent.id, 'subagent')
    if (!tool) throw new Error('subagent tool was not installed')
    const launch = Promise.resolve(tool.execute(DELEGATION, toolExecution(parent))).catch(
      (error: unknown) => error,
    )
    const childId = await writing.promise
    const closing = host.close()
    const disposing = Promise.withResolvers<void>()
    setImmediate(disposing.resolve)
    await disposing.promise
    const whileWriting = accessFor(grimoire, 'existing')
    persisted.resolve()
    const failure = await launch
    await closing
    hosts.pop()

    expect(whileWriting?.defaultTarget).toEqual(parseTarget('node:alpha'))
    expect(failure).toMatchObject({ code: 'cancelled', cause: { data: { dispatched: false } } })
    expect(startActivation).not.toHaveBeenCalled()
    expect([...records]).toEqual([['existing', existing]])
    expect(changes).toEqual([`put:${childId}`, `delete:${childId}`, 'close'])
  })

  it('does not wait for a dispatched startup and gives a late rejection its own rollback lease', async () => {
    const records = new Map<string, AgentAccessRecord>()
    const started = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const failure = new Error('provider did not publish a child')
    const { storageDomain, attached, changes } = managedStorage(records)
    const { host, grimoire } = await serve({
      storageDomain,
      subagents: {
        ...providers(),
        async startActivation(spec: { childId: string }) {
          started.resolve(spec.childId)
          await release.promise
          throw failure
        },
      },
    })
    await attached
    const parent = host.createAgent('parent')
    const tool = host.tool(parent.id, 'subagent')
    if (!tool) throw new Error('subagent tool was not installed')
    const launch = Promise.resolve(tool.execute(DELEGATION, toolExecution(parent))).catch(
      (error: unknown) => error,
    )
    const childId = await started.promise
    let closed = false
    const closing = host.close().then(() => {
      closed = true
    })
    try {
      await vi.waitFor(() => expect(closed).toBe(true))
      expect(accessFor(grimoire, childId)).toBeUndefined()
      expect(changes).toEqual([`put:${childId}`])
    } finally {
      release.resolve()
      await closing
      hosts.pop()
    }
    expect(await launch).toBe(failure)
    expect(records.has(childId)).toBe(false)
    expect(changes).toEqual([`put:${childId}`, `delete:${childId}`, 'close'])
  })
})

function providers() {
  const routes = new Map<string, object>()
  return {
    getProvider(name: string) {
      if (!routes.has(name))
        routes.set(name, {
          name,
          continuable: true,
          inheritsParentContext: false,
          capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
        })
      return routes.get(name)
    },
    resolveMaxDepth: () => undefined,
  }
}
