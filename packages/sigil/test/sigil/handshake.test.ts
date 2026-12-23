import { generateKeyPairSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  CLOSE_UNAUTHORIZED,
  CLOSE_VERSION_MISMATCH,
  MAX_DESCRIPTION_BYTES,
  PROTOCOL_VERSION,
} from '#sigil/protocol.gen'
import { formatPublicKey, parseTrustedKeys } from '#sigil/sigil/auth'
import { decodeNodeFrame, decodeNodeMessage } from '#sigil/sigil/frame'
import { evaluateHello } from '#sigil/sigil/handshake'

import type { Hello } from '#sigil/protocol.gen'
import type { NodeFrame } from '#sigil/sigil/frame'

const NODE_ID = '8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f'

function keypair(): Buffer {
  const { publicKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return der.subarray(der.length - 32)
}

function hello(overrides: Partial<Hello> = {}): Hello {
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
    description: '',
    machine: '',
    ...overrides,
  }
}

/** Assert a frame decodes and return it, failing with the decoder's own detail. */
function decodedFrame(raw: unknown): NodeFrame {
  const result = decodeNodeFrame(raw)
  expect(result.ok, JSON.stringify(raw)).toBe(true)
  if (!result.ok) throw new Error(result.detail)
  return result.frame
}

/** {@link decodedFrame} narrowed to the hello frame. */
function decodedHello(raw: unknown): Hello {
  const frame = decodedFrame(raw)
  if (frame.type !== 'hello') throw new Error(`expected a hello frame, got ${frame.type}`)
  return frame
}

describe('handshake evaluation', () => {
  it('a trusted peer on the current version may proceed under its configured alias', () => {
    expect(PROTOCOL_VERSION).toBe('4')
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    // `alpha` is only the node's self-reported name; the model-visible address alias
    // comes from the matching `trusted[].name` entry.
    const verdict = evaluateHello(hello({ pubkey: formatPublicKey(raw), name: 'alpha' }), trusted)
    expect(verdict).toEqual({
      ok: true,
      publicKey: raw,
      identity: {
        node_id: NODE_ID,
        name: 'workstation',
        os: 'linux',
        arch: 'x86_64',
        capabilities: [],
        shells: {},
        description: '',
        machine: '',
      },
    })
  })

  it('carries the node machine grouping into the identity untouched', () => {
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    const verdict = evaluateHello(
      hello({ pubkey: formatPublicKey(raw), machine: 'desk-1' }),
      trusted,
    )
    if (!verdict.ok) throw new Error(verdict.detail)
    expect(verdict.identity.machine).toBe('desk-1')
  })

  it('carries the node description into the identity untouched', () => {
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    const text = 'Linux host\nrun make check before pushing'
    const verdict = evaluateHello(
      hello({ pubkey: formatPublicKey(raw), description: text }),
      trusted,
    )
    if (!verdict.ok) throw new Error(verdict.detail)
    expect(verdict.identity.description).toBe(text)
  })

  it('carries the reported agent state root, and leaves it absent when there is none', () => {
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    const withRoot = evaluateHello(
      hello({ pubkey: formatPublicKey(raw), agents_root: '/home/dev/.agents' }),
      trusted,
    )
    if (!withRoot.ok) throw new Error(withRoot.detail)
    expect(withRoot.identity.agents_root).toBe('/home/dev/.agents')

    // Absence is a fact, not an empty string: the node tier does not exist here,
    // and the identity must not pretend it does.
    const without = evaluateHello(hello({ pubkey: formatPublicKey(raw) }), trusted)
    if (!without.ok) throw new Error(without.detail)
    expect('agents_root' in without.identity).toBe(false)
  })

  it('carries the node result retention into the identity untouched', () => {
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    const retention = { idle_ttl_ms: 3_600_000, max_lifetime_ms: 86_400_000 }
    const verdict = evaluateHello(
      hello({ pubkey: formatPublicKey(raw), result_retention: retention }),
      trusted,
    )
    if (!verdict.ok) throw new Error(verdict.detail)
    expect(verdict.identity.result_retention).toEqual(retention)

    const absent = evaluateHello(hello({ pubkey: formatPublicKey(raw) }), trusted)
    if (!absent.ok) throw new Error(absent.detail)
    expect('result_retention' in absent.identity).toBe(false)
  })

  it('a peer cannot take over another alias by self-reporting it', () => {
    const owner = keypair()
    const other = keypair()
    const trusted = parseTrustedKeys([
      { name: 'workstation', key: formatPublicKey(owner) },
      { name: 'build-box', key: formatPublicKey(other) },
    ])
    // The second key claims the first key's alias. Configuration, not the claim,
    // decides the address, so this is admitted as `build-box`.
    const verdict = evaluateHello(
      hello({ pubkey: formatPublicKey(other), name: 'workstation' }),
      trusted,
    )
    expect(verdict.ok).toBe(true)
    if (!verdict.ok) throw new Error('expected the trusted key to be admitted')
    expect(verdict.identity.name).toBe('build-box')
  })

  it('an incompatible version closes 4002 before trust is even considered', () => {
    const raw = keypair()
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(raw) }])
    // `3` is the previous contract: it lacks the current bindings, workspace
    // registration and program-data fields, so it is refused at the handshake
    // instead of served a frame shape it cannot act on.
    const verdict = evaluateHello(
      hello({ protocol_version: '3', pubkey: formatPublicKey(raw) }),
      trusted,
    )
    expect(verdict).toMatchObject({ ok: false, code: CLOSE_VERSION_MISMATCH })
  })

  it('an untrusted key closes 4001 and the detail names the full key', () => {
    const stranger = formatPublicKey(keypair())
    const trusted = parseTrustedKeys([{ name: 'workstation', key: formatPublicKey(keypair()) }])
    const verdict = evaluateHello(hello({ pubkey: stranger }), trusted)
    expect(verdict.ok).toBe(false)
    if (verdict.ok) throw new Error('expected an untrusted key rejection')
    expect(verdict.code).toBe(CLOSE_UNAUTHORIZED)
    expect(verdict.detail).toContain(stranger)
  })

  it('a malformed key closes 4001 rather than being compared loosely', () => {
    const verdict = evaluateHello(hello({ pubkey: 'ed25519:nothex' }), [])
    expect(verdict).toMatchObject({ ok: false, code: CLOSE_UNAUTHORIZED })
  })

  it('an empty trust list trusts nobody', () => {
    const verdict = evaluateHello(hello(), [])
    expect(verdict).toMatchObject({ ok: false, code: CLOSE_UNAUTHORIZED })
  })
})

describe('node frame decoding', () => {
  it('only node-to-sigil frames decode', () => {
    for (const raw of [
      'hello',
      null,
      [],
      {},
      { type: 'welcome' },
      { type: 'challenge', nonce: 'x' },
      { type: 'request', id: 'r', method: 'node.ping', params: {}, deadline_ms: 1 },
    ]) {
      expect(decodeNodeFrame(raw).ok, JSON.stringify(raw)).toBe(false)
    }
  })

  it('a hello must be structurally complete and legally named', () => {
    const complete = hello()
    expect(decodedFrame(complete).type).toBe('hello')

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
      { ...complete, description: null },
      { ...complete, description: 1 },
      { ...complete, description: 'ok\0nul' },
      { ...complete, description: 'a'.repeat(MAX_DESCRIPTION_BYTES + 1) },
    ]) {
      expect(decodeNodeFrame(broken).ok, JSON.stringify(broken)).toBe(false)
    }
  })

  it('a hello description is optional on the wire but text when present', () => {
    const complete = hello()
    // A node built before the field existed still handshakes: the gate applies
    // the same default the Rust decoder gets from `#[serde(default)]`.
    const { description: _absent, ...older } = complete
    expect(decodedHello(older).description).toBe('')

    const text = 'Windows box\nrun pwsh, not bash'
    expect(decodedHello({ ...complete, description: text }).description).toBe(text)

    // The bound is on bytes, not characters: 1365 three-byte characters fit
    // (4095), and one more overflows.
    const fits = '漢'.repeat(Math.floor(MAX_DESCRIPTION_BYTES / 3))
    expect(decodeNodeFrame({ ...complete, description: fits }).ok).toBe(true)
    expect(decodeNodeFrame({ ...complete, description: `${fits}漢` }).ok).toBe(false)
  })

  it('a hello machine grouping is optional on the wire but text when present', () => {
    const complete = hello()
    // No grouping is a fact, not a missing frame: the gate defaults it to empty.
    const { machine: _absent, ...older } = complete
    expect(decodedHello(older).machine).toBe('')

    expect(decodedHello({ ...complete, machine: 'desk-1' }).machine).toBe('desk-1')
    for (const broken of [null, 1, [], 'a\0b']) {
      expect(decodeNodeFrame({ ...complete, machine: broken }).ok, JSON.stringify(broken)).toBe(
        false,
      )
    }
  })

  it('a hello result retention is optional but both limits must be safe integers', () => {
    const complete = hello()
    const { result_retention: _absent, ...older } = complete
    expect(decodedHello(older)).not.toHaveProperty('result_retention')

    const retention = {
      idle_ttl_ms: 1_000,
      max_lifetime_ms: 9_000,
      store_id: '0123456789abcdef'.repeat(2),
    }
    expect(decodedHello({ ...complete, result_retention: retention }).result_retention).toEqual(
      retention,
    )

    for (const broken of [
      null,
      [],
      {},
      { idle_ttl_ms: 1_000 },
      { max_lifetime_ms: 9_000 },
      { idle_ttl_ms: -1, max_lifetime_ms: 9_000 },
      { idle_ttl_ms: 1.5, max_lifetime_ms: 9_000 },
      { idle_ttl_ms: 1_000, max_lifetime_ms: '9000' },
      { ...retention, store_id: 'bad-id' },
      { ...retention, store_id: null },
      { idle_ttl_ms: Number.MAX_SAFE_INTEGER + 1, max_lifetime_ms: 9_000 },
    ]) {
      expect(
        decodeNodeFrame({ ...complete, result_retention: broken }).ok,
        JSON.stringify(broken),
      ).toBe(false)
    }
  })

  it('auth frames carry only a signature', () => {
    const decoded = decodedFrame({ type: 'auth', signature: 'c2ln' })
    expect(decoded).toEqual({ type: 'auth', signature: 'c2ln' })
    expect(decodeNodeFrame({ type: 'auth' }).ok).toBe(false)
    expect(decodeNodeFrame({ type: 'auth', signature: 1 }).ok).toBe(false)
  })

  it('responses must state their outcome honestly', () => {
    expect(decodedFrame({ type: 'response', id: 'req-1', ok: true, result: {} })).toEqual({
      type: 'response',
      id: 'req-1',
      ok: true,
      result: {},
    })

    const failure = decodedFrame({
      type: 'response',
      id: 'req-1',
      ok: false,
      error: {
        code: 'upstream_error',
        message: 'method_unknown',
        data: { reason: 'method_unknown' },
      },
    })
    expect(failure).toMatchObject({
      type: 'response',
      ok: false,
      error: { code: 'upstream_error' },
    })

    for (const broken of [
      { type: 'response', id: 'req-1', ok: true },
      { type: 'response', id: '', ok: true, result: {} },
      { type: 'response', id: 'req-1', ok: 'yes', result: {} },
      { type: 'response', id: 'req-1', ok: false },
      { type: 'response', id: 'req-1', ok: false, error: { code: 'timeout' } },
      { type: 'response', id: 'req-1', ok: false, error: { message: 'no code' } },
      { type: 'response', id: 'req-1', ok: false, error: 'timeout' },
    ]) {
      expect(decodeNodeFrame(broken).ok, JSON.stringify(broken)).toBe(false)
    }
  })

  it('a text payload is parsed before it is validated', () => {
    for (const text of ['not json', 'null', '[]', '{"type":"hello"}']) {
      expect(decodeNodeMessage(text).ok, text).toBe(false)
    }
    const decoded = decodeNodeMessage(JSON.stringify(hello()))
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) throw new Error(decoded.detail)
    expect(decoded.frame.type).toBe('hello')
  })
})
