import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { formatPublicKey, parseTrustedKeys } from '../lib/auth.js'
import { decodeNodeFrame, decodeNodeMessage } from '../lib/frame.js'
import { evaluateHello } from '../lib/handshake.js'
import {
  CLOSE_UNAUTHORIZED,
  CLOSE_VERSION_MISMATCH,
  PROTOCOL_VERSION,
} from '../lib/protocol.gen.js'

const NODE_ID = '8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f'

function keypair() {
  const { publicKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return der.subarray(der.length - 32)
}

function hello(overrides = {}) {
  return {
    type: 'hello',
    protocol_version: PROTOCOL_VERSION,
    node_id: NODE_ID,
    name: 'alpha',
    pubkey: formatPublicKey(keypair()),
    os: 'linux',
    arch: 'x86_64',
    shells: {},
    capabilities: [],
    ...overrides,
  }
}

test('a trusted peer on the current version may proceed to the challenge', () => {
  const raw = keypair()
  const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
  const verdict = evaluateHello(hello({ pubkey: formatPublicKey(raw) }), trusted)
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.publicKey, raw)
  assert.deepEqual(verdict.identity, {
    node_id: NODE_ID,
    name: 'alpha',
    os: 'linux',
    arch: 'x86_64',
    capabilities: [],
    shells: {},
  })
})

test('an incompatible version closes 4002 before trust is even considered', () => {
  const raw = keypair()
  const trusted = parseTrustedKeys([{ key: formatPublicKey(raw) }])
  const verdict = evaluateHello(
    hello({ protocol_version: '1', pubkey: formatPublicKey(raw) }),
    trusted,
  )
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, CLOSE_VERSION_MISMATCH)
})

test('an untrusted key closes 4001 and the detail names the full key', () => {
  const stranger = formatPublicKey(keypair())
  const trusted = parseTrustedKeys([{ key: formatPublicKey(keypair()) }])
  const verdict = evaluateHello(hello({ pubkey: stranger }), trusted)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, CLOSE_UNAUTHORIZED)
  assert.match(verdict.detail, new RegExp(stranger))
})

test('a malformed key closes 4001 rather than being compared loosely', () => {
  const verdict = evaluateHello(hello({ pubkey: 'ed25519:nothex' }), [])
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, CLOSE_UNAUTHORIZED)
})

test('an empty trust list trusts nobody', () => {
  const verdict = evaluateHello(hello(), [])
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, CLOSE_UNAUTHORIZED)
})

test('only node-to-sigil frames decode', () => {
  assert.equal(decodeNodeFrame('hello').ok, false)
  assert.equal(decodeNodeFrame(null).ok, false)
  assert.equal(decodeNodeFrame([]).ok, false)
  assert.equal(decodeNodeFrame({}).ok, false)
  assert.equal(decodeNodeFrame({ type: 'welcome' }).ok, false)
  assert.equal(decodeNodeFrame({ type: 'challenge', nonce: 'x' }).ok, false)
  assert.equal(
    decodeNodeFrame({ type: 'request', id: 'r', method: 'node.ping', params: {}, deadline_ms: 1 })
      .ok,
    false,
  )
})

test('a hello must be structurally complete and legally named', () => {
  const complete = hello()
  const decoded = decodeNodeFrame(complete)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.frame.type, 'hello')

  for (const broken of [
    { ...complete, name: 'Alpha' },
    { ...complete, name: '' },
    { ...complete, name: 'alpha/beta' },
    { ...complete, node_id: '' },
    { ...complete, protocol_version: 0 },
    { ...complete, pubkey: undefined },
    { ...complete, shells: [] },
    { ...complete, capabilities: ['ok', 1] },
    { ...complete, capabilities: 'node.ping' },
    { ...complete, os: null },
  ]) {
    assert.equal(decodeNodeFrame(broken).ok, false, JSON.stringify(broken))
  }
})

test('auth frames carry only a signature', () => {
  const decoded = decodeNodeFrame({ type: 'auth', signature: 'c2ln' })
  assert.equal(decoded.ok, true)
  assert.deepEqual(decoded.frame, { type: 'auth', signature: 'c2ln' })
  assert.equal(decodeNodeFrame({ type: 'auth' }).ok, false)
  assert.equal(decodeNodeFrame({ type: 'auth', signature: 1 }).ok, false)
})

test('responses must state their outcome honestly', () => {
  const success = decodeNodeFrame({ type: 'response', id: 'req-1', ok: true, result: {} })
  assert.equal(success.ok, true)
  assert.deepEqual(success.frame, { type: 'response', id: 'req-1', ok: true, result: {} })

  const failure = decodeNodeFrame({
    type: 'response',
    id: 'req-1',
    ok: false,
    error: {
      code: 'upstream_error',
      message: 'method_unknown',
      data: { reason: 'method_unknown' },
    },
  })
  assert.equal(failure.ok, true)
  assert.equal(failure.frame.ok, false)
  assert.equal(failure.frame.error.code, 'upstream_error')

  for (const broken of [
    { type: 'response', id: 'req-1', ok: true },
    { type: 'response', id: '', ok: true, result: {} },
    { type: 'response', id: 'req-1', ok: 'yes', result: {} },
    { type: 'response', id: 'req-1', ok: false },
    { type: 'response', id: 'req-1', ok: false, error: { code: 'timeout' } },
    { type: 'response', id: 'req-1', ok: false, error: { message: 'no code' } },
    { type: 'response', id: 'req-1', ok: false, error: 'timeout' },
  ]) {
    assert.equal(decodeNodeFrame(broken).ok, false, JSON.stringify(broken))
  }
})

test('a text payload is parsed before it is validated', () => {
  assert.equal(decodeNodeMessage('not json').ok, false)
  assert.equal(decodeNodeMessage('null').ok, false)
  assert.equal(decodeNodeMessage('[]').ok, false)
  assert.equal(decodeNodeMessage('{"type":"hello"}').ok, false)
  const decoded = decodeNodeMessage(JSON.stringify(hello()))
  assert.equal(decoded.ok, true)
  assert.equal(decoded.frame.type, 'hello')
})
