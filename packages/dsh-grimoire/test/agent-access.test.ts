import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { evaluateTarget, requireAgentAccess } from 'arcanist'
import { keypair } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { startPlugin } from './support/plugin.js'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

import type { GrimoireHost } from '#dsh-grimoire/contract'

import type { PluginHost } from './support/plugin.js'

const hosts: PluginHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- hosts share the process-global plugin surface and close in order
    await host.close()
  }
})

async function serve(): Promise<{ host: PluginHost; grimoire: GrimoireHost }> {
  const keys = keypair()
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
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
    const fork = Session.create(
      forkId,
      history,
      {
        version: SESSION_FORMAT_VERSION,
        id: forkId,
        createdAt: 0,
        isSeeded: true,
        parentSession: childId,
      },
      SessionLogOffset(history.length),
    )
    const restored = Session.fromRestore(
      childId,
      history,
      { version: SESSION_FORMAT_VERSION, id: childId, createdAt: 0, isSeeded: true },
      SessionLogOffset(0),
      'detached',
    )

    host.createAgent(childId, { session: restored })
    host.createAgent(forkId, { session: fork })

    expectMissing(grimoire, childId)
    expect(host.tool(childId, 'recall')?.name).toBe('recall')
    expect(host.tool(childId, 'retain')).toBeUndefined()
    const access = requireAgentAccess(accessFor(grimoire, forkId), forkId)
    expect(evaluateTarget(access.permissions, { kind: 'global' })).toBe('allow')
    expect(host.tool(forkId, 'retain')?.name).toBe('retain')
  })
})
