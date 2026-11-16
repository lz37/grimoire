import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'

describe('AgentAccessStore', () => {
  it('registers roots explicitly and never promotes a missing managed child', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('root')

    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
    expect(store.get('child')).toBeUndefined()
    await expect(store.setDefaultTarget('child', { kind: 'global' })).rejects.toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })
  })

  it('replaces and clears only the default, preserving immutable permissions', async () => {
    const store = new MemoryAgentAccessStore()
    const permissions = { allow: [{ kind: 'node', node: 'dev' } as const], deny: [] }
    await store.registerManaged('child', {
      permissions,
      defaultTarget: { kind: 'node', node: 'dev' },
    })

    await store.setDefaultTarget('child', { kind: 'workspace', workspace: 'repo' })
    expect(store.get('child')).toEqual({
      permissions,
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })

    await store.setDefaultTarget('child', undefined)
    expect(store.get('child')).toEqual({ permissions })
  })
})
