import { describe, expect, it } from 'vitest'

import { MemoryAnchorStore } from '#arcanist/domain/anchor'

describe('MemoryAnchorStore', () => {
  it('replaces the whole anchor instead of merging', () => {
    const store = new MemoryAnchorStore()
    store.replace('a', { node: 'dev', workspace: 'proj' })

    expect(store.replace('a', { node: 'other' })).toEqual({ node: 'other' })
    expect(store.get('a')).toEqual({ node: 'other' })

    expect(store.replace('a', { workspace: 'proj' })).toEqual({ workspace: 'proj' })
    expect(store.get('a')).toEqual({ workspace: 'proj' })
  })

  it('clears both fields with an empty anchor', () => {
    const store = new MemoryAnchorStore()
    store.replace('a', { node: 'dev', workspace: 'proj' })

    expect(store.replace('a', {})).toEqual({})
    expect(store.get('a')).toEqual({})
  })

  it('keeps agents independent and deletes one without touching another', () => {
    const store = new MemoryAnchorStore()
    store.replace('a', { node: 'dev' })
    store.replace('b', { node: 'other' })

    store.delete('a')

    expect(store.get('a')).toEqual({})
    expect(store.get('b')).toEqual({ node: 'other' })
  })
})
