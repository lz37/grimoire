import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  authPayload,
  createNonce,
  decodeSignature,
  encodeBase64,
  findTrustedKey,
  formatPublicKey,
  parsePublicKey,
  parseTrustedKeys,
  verifyAuth,
} from '#sigil/sigil/auth'

const NODE_ID = '8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f'
/** Payload pinned by `crates/sigil-protocol/src/auth.rs` for nonce 0x00..=0x1f. */
const PAYLOAD_HEX =
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' +
  '38663134653435662d366131622d346433632d396532662d3061316232633364346535663' +
  '0'

/** Fresh keypair with its raw 32-byte public key. */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return { raw: der.subarray(der.length - 32), privateKey }
}

function nonce(byte = 0): Buffer {
  return Buffer.alloc(32, byte)
}

/** Assert a call throws and return the error for message inspection. */
function capture(run: () => unknown): Error {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('expected the call to throw')
}

describe('auth payload and keys', () => {
  it('the signed payload is nonce || node_id || version, matching the Rust fixture', () => {
    const fixture = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
    expect(authPayload(fixture, NODE_ID, '0').toString('hex')).toBe(PAYLOAD_HEX)
  })

  it('the payload has no separators or length prefixes', () => {
    expect(authPayload(Buffer.from('nonce'), 'node', '0')).toEqual(
      Buffer.concat([Buffer.from('nonce'), Buffer.from('node'), Buffer.from('0')]),
    )
  })

  it('public keys round-trip through the wire form', () => {
    const { raw } = keypair()
    const text = formatPublicKey(raw)
    expect(text).toMatch(/^ed25519:[0-9a-f]{64}$/)
    expect(parsePublicKey(text)).toEqual(raw)
  })

  it('malformed public keys are refused instead of half-accepted', () => {
    const { raw } = keypair()
    const hex = raw.toString('hex')
    for (const text of [
      hex,
      `ed25519:${hex.toUpperCase()}`,
      `ed25519:${hex.slice(2)}`,
      `ed25519:${hex}00`,
      `sha256:${hex}`,
      '',
    ]) {
      expect(parsePublicKey(text), text).toBeUndefined()
    }
  })
})

describe('trust list', () => {
  it('trust parsing rejects a bad entry and never echoes its value', () => {
    const secrets = '-----BEGIN PRIVATE KEY-----'
    const failure = capture(() => parseTrustedKeys([{ name: 'alpha', key: secrets }]))
    expect(failure.message).toMatch(/entry 0 \(alpha\)/)
    expect(failure.message).not.toContain(secrets)

    const { raw } = keypair()
    const trusted = parseTrustedKeys([{ name: 'alpha', key: formatPublicKey(raw) }])
    expect(trusted).toHaveLength(1)
    expect(trusted[0].name).toBe('alpha')
    expect(findTrustedKey(trusted, raw)).toEqual(trusted[0])
  })

  it('only the configured key matches', () => {
    const trustedOne = keypair()
    const trustedTwo = keypair()
    const trusted = parseTrustedKeys([
      { name: 'alpha', key: formatPublicKey(trustedOne.raw) },
      { name: 'beta', key: formatPublicKey(trustedTwo.raw) },
    ])
    const stranger = keypair()
    expect(findTrustedKey(trusted, trustedOne.raw)).toEqual(trusted[0])
    expect(findTrustedKey(trusted, trustedTwo.raw)).toEqual(trusted[1])
    expect(findTrustedKey(trusted, stranger.raw)).toBeUndefined()
  })

  it('a trust row without an alias is refused, not named after the node', () => {
    const { raw } = keypair()
    const failure = capture(() => parseTrustedKeys([{ key: formatPublicKey(raw) }]))
    expect(failure.message).toMatch(/entry 0/)
    expect(failure.message).toMatch(/name is required/)
    expect(failure.message).not.toContain(formatPublicKey(raw))
  })

  it('an empty or illegal alias is refused before any socket is served', () => {
    const empty = capture(() =>
      parseTrustedKeys([{ name: '', key: formatPublicKey(keypair().raw) }]),
    )
    expect(empty.message).toMatch(/entry 0/)
    expect(empty.message).toMatch(/name is required/)

    for (const name of ['Alpha', 'web box', 'win-box*', 'ünïcode', 'a/b', 'global', '.', '..']) {
      const failure = capture(() =>
        parseTrustedKeys([{ name, key: formatPublicKey(keypair().raw) }]),
      )
      expect(failure.message, name).toMatch(/entry 0/)
      expect(failure.message, name).toMatch(/must be lowercase letters, digits/)
    }
  })

  it('reserved and dot aliases cannot enter the trust list', () => {
    for (const name of ['global', '.', '..']) {
      const failure = capture(() =>
        parseTrustedKeys([{ name, key: formatPublicKey(keypair().raw) }]),
      )
      expect(failure.message, name).toMatch(/must not be "\.", "\.\." or "global"/)
    }
  })

  it('duplicate aliases are refused instead of picking the first row', () => {
    const first = keypair()
    const second = keypair()
    const failure = capture(() =>
      parseTrustedKeys([
        { name: 'alpha', key: formatPublicKey(first.raw) },
        { name: 'alpha', key: formatPublicKey(second.raw) },
      ]),
    )
    expect(failure.message).toMatch(/entry 1 \(alpha\)/)
    expect(failure.message).toMatch(/duplicate name/)
    expect(failure.message).not.toContain(formatPublicKey(second.raw))
  })

  it('duplicate public keys are refused and the message does not echo the key', () => {
    const { raw } = keypair()
    const text = formatPublicKey(raw)
    const failure = capture(() =>
      parseTrustedKeys([
        { name: 'alpha', key: text },
        { name: 'beta', key: text },
      ]),
    )
    expect(failure.message).toMatch(/entry 1 \(beta\)/)
    expect(failure.message).toMatch(/duplicate public key/)
    expect(failure.message).not.toContain(text)
  })
})

describe('signatures', () => {
  it('signatures round-trip and non-canonical encodings are refused', () => {
    const { raw, privateKey } = keypair()
    const payload = authPayload(nonce(), NODE_ID, '0')
    const signature = sign(null, payload, privateKey)
    const text = encodeBase64(signature)
    expect(decodeSignature(text)).toEqual(signature)
    expect(verifyAuth(raw, payload, signature)).toBe(true)

    expect(decodeSignature(text.slice(0, -1)), 'unpadded').toBeUndefined()
    expect(decodeSignature(`${text}AAAA`), 'too long').toBeUndefined()
    expect(decodeSignature('not base64!')).toBeUndefined()
    expect(decodeSignature(encodeBase64(Buffer.alloc(63))), 'short signature').toBeUndefined()
    // Re-padding an already padded body is not the canonical form.
    expect(decodeSignature(text.replace(/=+$/, ''))).toBeUndefined()
  })

  it('a signature from the wrong key or over other bytes does not verify', () => {
    const owner = keypair()
    const impostor = keypair()
    const payload = authPayload(nonce(), NODE_ID, '0')
    const signature = sign(null, payload, owner.privateKey)

    expect(verifyAuth(owner.raw, payload, signature)).toBe(true)
    expect(verifyAuth(impostor.raw, payload, signature)).toBe(false)
    expect(verifyAuth(owner.raw, authPayload(nonce(1), NODE_ID, '0'), signature)).toBe(false)

    const otherId = authPayload(nonce(), 'another-node', '0')
    expect(verifyAuth(owner.raw, otherId, signature)).toBe(false)
    const otherVersion = authPayload(nonce(), NODE_ID, '1')
    expect(verifyAuth(owner.raw, otherVersion, signature)).toBe(false)
    // Random bytes are not a valid signature for anything.
    expect(verifyAuth(owner.raw, payload, Buffer.alloc(64, 7))).toBe(false)
  })

  it('challenge nonces are 32 fresh random bytes', () => {
    const first = createNonce()
    expect(first).toHaveLength(32)
    expect(first).not.toEqual(createNonce())
    expect(encodeBase64(first)).toHaveLength(44)
  })
})
