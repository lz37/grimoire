import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'

import { composedRuntime } from './target-stages-fixture.js'

describe('production in-flight target revocation', () => {
  it('keeps the original caller for an admitted read while later calls see revocation', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('parent')
    const alpha = { kind: 'node', node: 'alpha' } as const
    await store.registerManaged('child', { permissions: { allow: [alpha] } })
    const admitted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const requests: string[] = []
    const { call, calls } = composedRuntime(store, {
      read: async (node, agent) => {
        requests.push(`${agent}:${node}`)
        if (node === 'alpha') {
          admitted.resolve()
          return release.promise
        }
        return '1:beta'
      },
    })
    await call('set_default_target', { target: 'node:alpha' }, 'parent')
    const pending = call('read', { path: '/a' }, 'parent')
    await admitted.promise
    await call('set_default_target', { target: 'node:beta' }, 'parent')
    const later = await call('read', { path: '/b' }, 'parent')
    expect(later.text).toBe('1:beta')
    await store.remove('parent')
    expect(
      (await call('read', { target: 'node:alpha', path: '/a' }, 'parent')).value,
    ).toMatchObject({ code: 'target_denied' })
    expect((await call('read', { target: 'node:beta', path: '/b' }, 'child')).value).toMatchObject({
      code: 'target_denied',
    })
    release.resolve('1:alpha')
    expect((await pending).text).toBe('1:alpha')
    expect(later.text).toBe('1:beta')
    expect(requests).toEqual(['parent:alpha', 'parent:beta'])
    expect(calls.rpc).toEqual(['alpha:fs.stat', 'alpha:fs.read', 'beta:fs.stat', 'beta:fs.read'])
  })
})
