import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeRegistry } from '../lib/registry.js'

function identity(overrides = {}) {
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

const AT = new Date('2026-10-28T00:00:00.000Z')
const LATER = new Date('2026-10-28T00:00:05.000Z')

test('admission publishes online metadata stamped with the admission instant', () => {
  const registry = new NodeRegistry()
  const admitted = registry.admit(identity(), AT)
  assert.equal(admitted.ok, true)
  assert.deepEqual(admitted.meta, {
    node_id: 'node-1',
    name: 'alpha',
    os: 'linux',
    arch: 'x86_64',
    status: 'online',
    capabilities: [],
    shells: {},
    last_seen: AT.toISOString(),
  })
  assert.deepEqual(registry.list(), [admitted.meta])
})

test('a second node cannot take a name while it is online', () => {
  const registry = new NodeRegistry()
  assert.equal(registry.admit(identity(), AT).ok, true)
  assert.deepEqual(registry.admit(identity({ node_id: 'node-2' }), LATER), {
    ok: false,
    reason: 'name_conflict',
  })
  // The conflict leaves the first node untouched and the name unambiguous.
  assert.deepEqual(registry.findByName('alpha')?.node_id, 'node-1')
})

test('the same node_id may not connect twice while it is online', () => {
  const registry = new NodeRegistry()
  assert.equal(registry.admit(identity(), AT).ok, true)
  assert.deepEqual(registry.admit(identity(), LATER), { ok: false, reason: 'name_conflict' })
})

test('going offline keeps the record addressable with a fresh last_seen', () => {
  const registry = new NodeRegistry()
  registry.admit(identity(), AT)
  assert.equal(registry.markOffline('node-1', LATER), true)
  const meta = registry.findByName('alpha')
  assert.equal(meta?.status, 'offline')
  assert.equal(meta?.last_seen, LATER.toISOString())
  assert.equal(registry.list().length, 1)
  // A second transition is not news.
  assert.equal(registry.markOffline('node-1', AT), false)
})

test('an offline record can be re-admitted by the same node', () => {
  const registry = new NodeRegistry()
  registry.admit(identity(), AT)
  registry.markOffline('node-1', LATER)
  const admitted = registry.admit(identity(), AT)
  assert.equal(admitted.ok, true)
  assert.equal(admitted.meta.status, 'online')
})

test('a different node may reclaim the name of an offline record', () => {
  const registry = new NodeRegistry()
  registry.admit(identity(), AT)
  registry.markOffline('node-1', LATER)
  const admitted = registry.admit(identity({ node_id: 'node-2' }), LATER)
  assert.equal(admitted.ok, true)
  assert.equal(registry.list().length, 1)
  assert.equal(registry.get('node-1'), undefined)
  assert.equal(registry.findByName('alpha')?.node_id, 'node-2')
})

test('touch refreshes last_seen without changing state', () => {
  const registry = new NodeRegistry()
  registry.admit(identity(), AT)
  assert.equal(registry.touch('node-1', LATER), true)
  assert.equal(registry.get('node-1')?.last_seen, LATER.toISOString())
  assert.equal(registry.get('node-1')?.status, 'online')
  assert.equal(registry.touch('missing', LATER), false)
})

test('listing filters by glob and orders by name', () => {
  const registry = new NodeRegistry()
  registry.admit(identity({ node_id: 'c', name: 'charlie' }), AT)
  registry.admit(identity({ node_id: 'a', name: 'alpha' }), AT)
  registry.admit(identity({ node_id: 'b', name: 'bravo' }), AT)
  registry.markOffline('b', LATER)
  assert.deepEqual(
    registry.list().map((meta) => meta.name),
    ['alpha', 'bravo', 'charlie'],
  )
  assert.deepEqual(
    registry.list('b*').map((meta) => meta.name),
    ['bravo'],
  )
  // Offline records stay listed: the registry is the addressing authority.
  assert.equal(registry.list('b*')[0].status, 'offline')
  assert.deepEqual(registry.list('nothing*'), [])
})

test('returned metadata is a copy the caller cannot use to rewrite registry state', () => {
  const registry = new NodeRegistry()
  const admitted = registry.admit(
    identity({ capabilities: ['node.ping'], shells: { bash: { available: true } } }),
    AT,
  )
  assert.equal(admitted.ok, true)
  admitted.meta.capabilities.push('tampered')
  admitted.meta.shells.zsh = { available: true }
  admitted.meta.status = 'offline'
  const meta = registry.get('node-1')
  assert.deepEqual(meta?.capabilities, ['node.ping'])
  assert.deepEqual(Object.keys(meta?.shells ?? {}), ['bash'])
  assert.equal(meta?.status, 'online')
})
