import { describe, expect, it } from 'vitest'
import type { NodeMeta } from '../lib/protocol.gen.js'
import { NodeRegistry, type AdmitResult, type NodeIdentity } from '../lib/registry.js'

function identity(overrides: Partial<NodeIdentity> = {}): NodeIdentity {
  return {
    node_id: 'node-1',
    name: 'alpha',
    os: 'linux',
    arch: 'x86_64',
    capabilities: [],
    shells: {},
    ...overrides,
  }
}

/** Narrow one admission to its success shape, failing on the conflict reason. */
function admitted(result: AdmitResult): { readonly meta: NodeMeta; readonly generation: number } {
  if (!result.ok) throw new Error(result.reason)
  return result
}

const AT = new Date('2026-10-28T00:00:00.000Z')
const LATER = new Date('2026-10-28T00:00:05.000Z')
const LATEST = new Date('2026-10-28T00:00:09.000Z')

describe('NodeRegistry', () => {
  it('admission publishes online metadata stamped with the admission instant', () => {
    const registry = new NodeRegistry()
    const { meta, generation } = admitted(registry.admit(identity(), AT))
    expect(meta).toEqual({
      node_id: 'node-1',
      name: 'alpha',
      os: 'linux',
      arch: 'x86_64',
      status: 'online',
      capabilities: [],
      shells: {},
      last_seen: AT.toISOString(),
    })
    expect(generation).toBeGreaterThan(0)
    expect(registry.list()).toEqual([meta])
  })

  it('the same node_id takes over its own online record', () => {
    const registry = new NodeRegistry()
    const first = admitted(registry.admit(identity(), AT))
    const second = admitted(registry.admit(identity({ os: 'freebsd' }), LATER))
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(second.meta).toMatchObject({
      node_id: 'node-1',
      status: 'online',
      os: 'freebsd',
      last_seen: LATER.toISOString(),
    })
    expect(registry.list()).toHaveLength(1)
  })

  it('a replaced admission can no longer mutate the record it lost', () => {
    const registry = new NodeRegistry()
    const replaced = admitted(registry.admit(identity(), AT))
    const current = admitted(registry.admit(identity(), LATER))

    expect(registry.markOffline('node-1', replaced.generation, LATEST)).toBe(false)
    expect(registry.touch('node-1', replaced.generation, LATEST)).toBe(false)
    expect(registry.get('node-1')).toMatchObject({
      status: 'online',
      last_seen: LATER.toISOString(),
    })

    // The holder of the live fence still owns every transition.
    expect(registry.touch('node-1', current.generation, LATEST)).toBe(true)
    expect(registry.get('node-1')?.last_seen).toBe(LATEST.toISOString())
    expect(registry.markOffline('node-1', current.generation, LATEST)).toBe(true)
    expect(registry.get('node-1')?.status).toBe('offline')
  })

  it('a different node cannot take a name while it is online', () => {
    const registry = new NodeRegistry()
    expect(registry.admit(identity(), AT).ok).toBe(true)
    expect(registry.admit(identity({ node_id: 'node-2' }), LATER)).toEqual({
      ok: false,
      reason: 'name_conflict',
    })
    // The conflict leaves the first node untouched and the name unambiguous.
    expect(registry.findByName('alpha')?.node_id).toBe('node-1')
    expect(registry.get('node-2')).toBeUndefined()
  })

  it('a node may rename itself on reconnect, releasing the old name', () => {
    const registry = new NodeRegistry()
    registry.admit(identity(), AT)
    const renamed = admitted(registry.admit(identity({ name: 'beta' }), LATER))
    expect(renamed.meta.name).toBe('beta')
    expect(registry.findByName('alpha')).toBeUndefined()
    expect(registry.findByName('beta')?.node_id).toBe('node-1')
    // The freed name is immediately usable by another node.
    expect(registry.admit(identity({ node_id: 'node-2', name: 'alpha' }), LATER).ok).toBe(true)
  })

  it('going offline keeps the record addressable with a fresh last_seen', () => {
    const registry = new NodeRegistry()
    const { generation } = admitted(registry.admit(identity(), AT))
    expect(registry.markOffline('node-1', generation, LATER)).toBe(true)
    const meta = registry.findByName('alpha')
    expect(meta?.status).toBe('offline')
    expect(meta?.last_seen).toBe(LATER.toISOString())
    expect(registry.list()).toHaveLength(1)
    // A second transition is not news.
    expect(registry.markOffline('node-1', generation, AT)).toBe(false)
  })

  it('an offline record can be re-admitted by the same node', () => {
    const registry = new NodeRegistry()
    const first = admitted(registry.admit(identity(), AT))
    registry.markOffline('node-1', first.generation, LATER)
    const second = admitted(registry.admit(identity(), AT))
    expect(second.meta.status).toBe('online')
    expect(second.generation).toBeGreaterThan(first.generation)
  })

  it('a different node may reclaim the name of an offline record', () => {
    const registry = new NodeRegistry()
    const first = admitted(registry.admit(identity(), AT))
    registry.markOffline('node-1', first.generation, LATER)
    const meta = admitted(registry.admit(identity({ node_id: 'node-2' }), LATER)).meta
    expect(meta.node_id).toBe('node-2')
    expect(registry.list()).toHaveLength(1)
    expect(registry.get('node-1')).toBeUndefined()
    expect(registry.findByName('alpha')?.node_id).toBe('node-2')
  })

  it('touch refreshes last_seen without changing state', () => {
    const registry = new NodeRegistry()
    const { generation } = admitted(registry.admit(identity(), AT))
    expect(registry.touch('node-1', generation, LATER)).toBe(true)
    expect(registry.get('node-1')?.last_seen).toBe(LATER.toISOString())
    expect(registry.get('node-1')?.status).toBe('online')
    expect(registry.touch('missing', generation, LATER)).toBe(false)
    expect(registry.touch('node-1', generation + 1, LATER)).toBe(false)
  })

  it('listing filters by glob and orders by name', () => {
    const registry = new NodeRegistry()
    const charlie = admitted(registry.admit(identity({ node_id: 'c', name: 'charlie' }), AT))
    registry.admit(identity({ node_id: 'a', name: 'alpha' }), AT)
    const bravo = admitted(registry.admit(identity({ node_id: 'b', name: 'bravo' }), AT))
    registry.markOffline('b', bravo.generation, LATER)
    expect(charlie.meta.name).toBe('charlie')
    expect(registry.list().map((meta) => meta.name)).toEqual(['alpha', 'bravo', 'charlie'])
    expect(registry.list('b*').map((meta) => meta.name)).toEqual(['bravo'])
    // Offline records stay listed: the registry is the addressing authority.
    expect(registry.list('b*')[0].status).toBe('offline')
    expect(registry.list('nothing*')).toEqual([])
  })

  it('returned metadata is a copy the caller cannot use to rewrite registry state', () => {
    const registry = new NodeRegistry()
    const { meta } = admitted(
      registry.admit(
        identity({ capabilities: ['node.ping'], shells: { bash: { available: true } } }),
        AT,
      ),
    )
    meta.capabilities.push('tampered')
    meta.shells.zsh = { available: true }
    meta.status = 'offline'
    const stored = registry.get('node-1')
    expect(stored?.capabilities).toEqual(['node.ping'])
    expect(Object.keys(stored?.shells ?? {})).toEqual(['bash'])
    expect(stored?.status).toBe('online')
  })
})
