import { evaluateTarget, requireAgentAccess } from 'arcanist'
import { keypair } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { startPlugin } from './support/plugin.js'

import type { GrimoireHost } from '#dsh-grimoire/contract'

import type { PluginHost } from './support/plugin.js'

const hosts: PluginHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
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
})
