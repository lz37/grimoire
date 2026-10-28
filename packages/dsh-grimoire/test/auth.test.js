import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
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
} from '../lib/auth.js'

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

function nonce(byte = 0) {
  return Buffer.alloc(32, byte)
}

test('the signed payload is nonce || node_id || version, matching the Rust fixture', () => {
  const fixture = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
  assert.equal(authPayload(fixture, NODE_ID, '0').toString('hex'), PAYLOAD_HEX)
})

test('the payload has no separators or length prefixes', () => {
  assert.deepEqual(
    authPayload(Buffer.from('nonce'), 'node', '0'),
    Buffer.concat([Buffer.from('nonce'), Buffer.from('node'), Buffer.from('0')]),
  )
})

test('public keys round-trip through the wire form', () => {
  const { raw } = keypair()
  const text = formatPublicKey(raw)
  assert.match(text, /^ed25519:[0-9a-f]{64}$/)
  assert.deepEqual(parsePublicKey(text), raw)
})

test('malformed public keys are refused instead of half-accepted', () => {
  const { raw } = keypair()
  const hex = raw.toString('hex')
  assert.equal(parsePublicKey(hex), undefined)
  assert.equal(parsePublicKey(`ed25519:${hex.toUpperCase()}`), undefined)
  assert.equal(parsePublicKey(`ed25519:${hex.slice(2)}`), undefined)
  assert.equal(parsePublicKey(`ed25519:${hex}00`), undefined)
  assert.equal(parsePublicKey(`sha256:${hex}`), undefined)
  assert.equal(parsePublicKey(''), undefined)
})

test('trust parsing rejects a bad entry and never echoes its value', () => {
  const secrets = '-----BEGIN PRIVATE KEY-----'
  assert.throws(
    () => parseTrustedKeys([{ name: 'alpha', key: secrets }]),
    (error) => {
      assert.match(error.message, /entry 0 \(alpha\)/)
      assert.equal(error.message.includes(secrets), false)
      return true
    },
  )
  const { raw } = keypair()
  const trusted = parseTrustedKeys([{ name: 'alpha', key: formatPublicKey(raw) }])
  assert.equal(trusted.length, 1)
  assert.equal(trusted[0].name, 'alpha')
  assert.deepEqual(findTrustedKey(trusted, raw), trusted[0])
})

test('only the configured key matches', () => {
  const trustedOne = keypair()
  const trustedTwo = keypair()
  const trusted = parseTrustedKeys([
    { key: formatPublicKey(trustedOne.raw) },
    { key: formatPublicKey(trustedTwo.raw) },
  ])
  const stranger = keypair()
  assert.equal(findTrustedKey(trusted, trustedOne.raw), trusted[0])
  assert.equal(findTrustedKey(trusted, trustedTwo.raw), trusted[1])
  assert.equal(findTrustedKey(trusted, stranger.raw), undefined)
})

test('signatures round-trip and non-canonical encodings are refused', () => {
  const { raw, privateKey } = keypair()
  const payload = authPayload(nonce(), NODE_ID, '0')
  const signature = sign(null, payload, privateKey)
  const text = encodeBase64(signature)
  assert.deepEqual(decodeSignature(text), signature)
  assert.equal(verifyAuth(raw, payload, signature), true)

  assert.equal(decodeSignature(text.slice(0, -1)), undefined, 'unpadded')
  assert.equal(decodeSignature(`${text}AAAA`), undefined, 'too long')
  assert.equal(decodeSignature('not base64!'), undefined)
  assert.equal(decodeSignature(encodeBase64(Buffer.alloc(63))), undefined, 'short signature')
  // Re-padding an already padded body is not the canonical form.
  assert.equal(decodeSignature(text.replace(/=+$/, '')), undefined)
})

test('a signature from the wrong key or over other bytes does not verify', () => {
  const owner = keypair()
  const impostor = keypair()
  const payload = authPayload(nonce(), NODE_ID, '0')
  const signature = sign(null, payload, owner.privateKey)

  assert.equal(verifyAuth(owner.raw, payload, signature), true)
  assert.equal(verifyAuth(impostor.raw, payload, signature), false)
  assert.equal(verifyAuth(owner.raw, authPayload(nonce(1), NODE_ID, '0'), signature), false)

  const otherId = authPayload(nonce(), 'another-node', '0')
  assert.equal(verifyAuth(owner.raw, otherId, signature), false)
  const otherVersion = authPayload(nonce(), NODE_ID, '1')
  assert.equal(verifyAuth(owner.raw, otherVersion, signature), false)
  // Random bytes are not a valid signature for anything.
  assert.equal(verifyAuth(owner.raw, payload, Buffer.alloc(64, 7)), false)
})

test('challenge nonces are 32 fresh random bytes', () => {
  const first = createNonce()
  assert.equal(first.length, 32)
  assert.notDeepEqual(first, createNonce())
  assert.equal(encodeBase64(first).length, 44)
})
