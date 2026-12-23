import { describe, expect, it } from 'vitest'

import { NodeRegistry } from '#sigil/sigil/registry'

import type { NodeMeta } from '#sigil/protocol.gen'
import type { AdmitResult, NodeIdentity, NodeReplacement } from '#sigil/sigil/registry'

function identity(overrides: Partial<NodeIdentity> = {}): NodeIdentity {
  return {
    node_id: 'node-1',
    name: 'alpha',
    os: 'linux',
    arch: 'x86_64',
    capabilities: [],
    shells: {},
    description: '',
    machine: '',
    ...overrides,
  }
}

/** Narrow one admission to its success shape, failing on the conflict reason. */
function admitted(result: AdmitResult): {
  readonly meta: NodeMeta
  readonly generation: number
  readonly replacement?: NodeReplacement
} {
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
      description_summary: '',
      machine: '',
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

  it('refuses unaddressable names at admission', () => {
    const registry = new NodeRegistry()
    for (const name of ['global', '.', '..']) {
      expect(registry.admit(identity({ name }), AT)).toEqual({
        ok: false,
        reason: 'invalid_name',
      })
    }
    expect(registry.list()).toEqual([])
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
    expect(registry.onlineGeneration('node-1')).toBe(first.generation)
    registry.markOffline('node-1', first.generation, LATER)
    expect(registry.onlineGeneration('node-1')).toBeUndefined()
    const second = admitted(registry.admit(identity(), AT))
    expect(registry.onlineGeneration('node-1')).toBe(second.generation)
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

  it('admitting a new node_id over an offline name reports the replacement', () => {
    const registry = new NodeRegistry()
    const first = admitted(registry.admit(identity(), AT))
    registry.markOffline('node-1', first.generation, LATER)
    const result = registry.admit(identity({ node_id: 'node-2' }), LATER)
    expect(result).toMatchObject({
      ok: true,
      replacement: { name: 'alpha', previousNodeId: 'node-1', nodeId: 'node-2' },
    })
  })

  it('the same node_id never reports itself as a replacement', () => {
    const registry = new NodeRegistry()
    const first = admitted(registry.admit(identity(), AT))
    // Taking over its own live record is a reconnect, not a replacement.
    expect(admitted(registry.admit(identity({ os: 'freebsd' }), LATER)).replacement).toBeUndefined()
    // Nor is re-admitting the same record once it went offline.
    const current = admitted(registry.admit(identity(), LATEST))
    registry.markOffline('node-1', current.generation, LATEST)
    expect(admitted(registry.admit(identity(), LATEST)).replacement).toBeUndefined()
    // Renaming itself leaves the old name behind; nobody was displaced.
    expect(admitted(registry.admit(identity({ name: 'beta' }), LATEST)).replacement).toBeUndefined()
    expect(first.generation).toBeLessThan(current.generation)
  })

  it('a rename over an offline name reports that name and keeps both identities', () => {
    const registry = new NodeRegistry()
    // node-1 is online under `alpha`; `beta` was held by node-2, now offline.
    admitted(registry.admit(identity(), AT))
    const holder = admitted(registry.admit(identity({ node_id: 'node-2', name: 'beta' }), AT))
    registry.markOffline('node-2', holder.generation, LATER)
    const renamed = admitted(registry.admit(identity({ name: 'beta' }), LATER))
    expect(renamed.replacement).toEqual({
      name: 'beta',
      previousNodeId: 'node-2',
      nodeId: 'node-1',
    })
    expect(renamed.meta).toMatchObject({ node_id: 'node-1', name: 'beta', status: 'online' })
    // Both old addresses are gone from the registry; the reported fact is the
    // only survivor of the displaced identity.
    expect(registry.get('node-2')).toBeUndefined()
    expect(registry.findByName('alpha')).toBeUndefined()
    expect(registry.findByName('beta')?.node_id).toBe('node-1')
    expect(registry.list().map((meta) => meta.name)).toEqual(['beta'])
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

describe('node description', () => {
  it('publishes the first non-empty line as the list summary', () => {
    const registry = new NodeRegistry()
    const { meta } = admitted(
      registry.admit(
        identity({ description: '\n  \t\n  Build host; run make check.  \nssh on 2222' }),
        AT,
      ),
    )
    expect(meta.description_summary).toBe('Build host; run make check.')
  })

  it('carries the machine grouping verbatim so rows can be grouped', () => {
    const registry = new NodeRegistry()
    const { meta } = admitted(registry.admit(identity({ machine: 'desk-1' }), AT))
    expect(meta.machine).toBe('desk-1')

    // A node that declares no grouping still has the field, empty: the row is the
    // protocol's frozen shape, not a bag of optional keys.
    const blank = admitted(registry.admit(identity({ node_id: 'node-2', name: 'beta' }), LATER))
    expect(blank.meta.machine).toBe('')
  })

  it('bounds the summary in UTF-8 bytes without splitting a code point', () => {
    const registry = new NodeRegistry()
    const wide = admitted(registry.admit(identity({ description: '漢'.repeat(100) }), AT))
    // 256 bytes is 85 three-byte characters and a partial one, which is dropped.
    expect(wide.meta.description_summary).toBe('漢'.repeat(85))
    expect(Buffer.byteLength(wide.meta.description_summary, 'utf8')).toBe(255)

    const ascii = admitted(registry.admit(identity({ description: 'a'.repeat(300) }), LATER))
    expect(ascii.meta.description_summary).toBe('a'.repeat(256))
  })

  it('keeps the full text addressable without a round trip, offline included', () => {
    const registry = new NodeRegistry()
    const text = 'Windows box\nrun powershell only'
    const { generation } = admitted(registry.admit(identity({ description: text }), AT))
    expect(registry.description('alpha')).toBe(text)
    expect(registry.markOffline('node-1', generation, LATER)).toBe(true)
    expect(registry.description('alpha')).toBe(text)
    expect(registry.description('missing')).toBeUndefined()
  })

  it('keeps the reported agent state root addressable, and absence as absence', () => {
    const registry = new NodeRegistry()
    admitted(registry.admit(identity({ agents_root: '/home/dev/.agents' }), AT))
    admitted(registry.admit(identity({ node_id: 'node-2', name: 'beta' }), LATER))

    expect(registry.agentsRoot('node-1')).toBe('/home/dev/.agents')
    // A platform without writable agent state reports nothing, and the registry
    // has no path to offer in its place.
    expect(registry.agentsRoot('node-2')).toBeUndefined()
    expect(registry.agentsRoot('node-missing')).toBeUndefined()
    // Node metadata is the protocol's own shape: the root is an address, not a row.
    expect(registry.get('node-1')).not.toHaveProperty('agents_root')
  })

  it('answers the advertised retention only for a live known identity', () => {
    const registry = new NodeRegistry()
    const retention = { idle_ttl_ms: 1_200, max_lifetime_ms: 9_600 }
    const input = { ...retention }
    const { generation, meta } = admitted(registry.admit(identity({ result_retention: input }), AT))
    expect(registry.resultRetention('node-1')).toEqual(retention)
    expect(registry.resultRetention('missing')).toBeUndefined()
    // Neither node metadata nor the caller's own input can rewrite or expose it.
    expect(meta).not.toHaveProperty('result_retention')
    expect(registry.get('node-1')).not.toHaveProperty('result_retention')
    input.idle_ttl_ms = 1
    const copy = registry.resultRetention('node-1')
    if (copy === undefined) throw new Error('expected a retention policy')
    copy.max_lifetime_ms = 1
    expect(registry.resultRetention('node-1')).toEqual(retention)

    // Going offline leaves no live policy to apply.
    expect(registry.markOffline('node-1', generation, LATER)).toBe(true)
    expect(registry.resultRetention('node-1')).toBeUndefined()
  })

  it('treats an absent retention as undefined and follows a reconnect', () => {
    const registry = new NodeRegistry()
    admitted(registry.admit(identity(), AT))
    expect(registry.resultRetention('node-1')).toBeUndefined()

    const first = { idle_ttl_ms: 1_000, max_lifetime_ms: 5_000 }
    admitted(registry.admit(identity({ result_retention: first }), LATER))
    expect(registry.resultRetention('node-1')).toEqual(first)

    const next = { idle_ttl_ms: 2_000, max_lifetime_ms: 7_000 }
    admitted(registry.admit(identity({ result_retention: next }), LATEST))
    expect(registry.resultRetention('node-1')).toEqual(next)

    admitted(registry.admit(identity(), LATEST))
    expect(registry.resultRetention('node-1')).toBeUndefined()
  })

  it('follows a rename to the name the node holds now', () => {
    const registry = new NodeRegistry()
    admitted(registry.admit(identity({ description: 'noted' }), AT))
    const renamed = admitted(
      registry.admit(identity({ name: 'beta', description: 'noted' }), LATER),
    )
    expect(renamed.meta.name).toBe('beta')
    expect(registry.description('alpha')).toBeUndefined()
    expect(registry.description('beta')).toBe('noted')
  })
})
