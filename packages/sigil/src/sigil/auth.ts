/**
 * Ed25519 handshake authentication in Node's own crypto.
 *
 * The wire rules are fixed by the protocol contract: keys are `ed25519:` plus 64
 * lowercase hex characters, the nonce is 32 raw random bytes and the signature
 * 64 raw Ed25519 bytes, both standard padded base64, and the signed payload is
 * `raw_nonce || utf8(node_id) || utf8(protocol_version)` with no separators.
 *
 * Verification happens against a KeyObject rebuilt from the raw 32-byte public
 * key, so a key that is not a valid curve point fails verification instead of
 * being trusted because it was configured. Nothing here logs or stores key
 * material: the caller decides what a rejection says.
 */
import { createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from 'node:crypto'
import { ED25519_PREFIX } from '#sigil/protocol.gen'
import { isNodeName } from '#sigil/resources/res-path'

/** Raw Ed25519 public key length in bytes. */
const KEY_BYTES = 32
/** Lowercase hex characters in an encoded public key. */
const KEY_HEX_LEN = KEY_BYTES * 2
/** Raw challenge nonce length in bytes. */
const NONCE_BYTES = 32
/** Raw Ed25519 signature length in bytes. */
const SIGNATURE_BYTES = 64
/** Standard padded base64 alphabet. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
/** Lowercase hex only: the wire form is fixed and uppercase is a different string. */
const HEX = /^[0-9a-f]+$/
/** DER prefix turning a raw Ed25519 public key into a SubjectPublicKeyInfo. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** One configured trusted public key. */
export interface TrustedKey {
  /** Model-visible routing alias from configuration; unique across the list. */
  readonly name: string
  /** Full encoded public key, `ed25519:<64 lowercase hex>`. */
  readonly key: string
  /** Raw 32 key bytes used for constant-time comparison. */
  readonly raw: Buffer
}

/** Rebuild a usable KeyObject from raw Ed25519 public key bytes. */
function publicKeyObject(raw: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

/**
 * Decode one encoded public key.
 * @param text - `ed25519:` followed by 64 lowercase hex characters.
 * @returns raw key bytes, or undefined when the text is not that exact form.
 */
export function parsePublicKey(text: string): Buffer | undefined {
  if (!text.startsWith(ED25519_PREFIX)) return undefined
  const hex = text.slice(ED25519_PREFIX.length)
  if (hex.length !== KEY_HEX_LEN || !HEX.test(hex)) return undefined
  return Buffer.from(hex, 'hex')
}

/**
 * Encode raw public key bytes in the wire form.
 * @param raw - 32 key bytes.
 * @returns `ed25519:<64 lowercase hex>`.
 */
export function formatPublicKey(raw: Buffer): string {
  return `${ED25519_PREFIX}${raw.toString('hex')}`
}

/**
 * Name one trust-list row for an error message.
 * @param index - zero-based row index in configuration order.
 * @param name - the row's alias, when it has one worth quoting.
 * @returns `entry N` or `entry N (alias)`.
 */
function labelOf(index: number, name: string): string {
  return `entry ${index} (${name})`
}

/**
 * Validate the configured trust list before any socket is served.
 * @param entries - `{ name?, key }` rows from plugin configuration.
 * @returns parsed keys, in configuration order.
 * @throws Error naming the offending row, never echoing its key: a mistyped
 *   private key would otherwise be copied into a log or an error message. A
 *   missing, empty or illegal alias, a duplicate alias, and a duplicate key are
 *   all refused here rather than resolved by picking a row or a winner.
 */
export function parseTrustedKeys(
  entries: readonly { readonly name?: string; readonly key: string }[],
): TrustedKey[] {
  const keys: TrustedKey[] = []
  for (const [index, entry] of entries.entries()) {
    const { name } = entry
    if (name === undefined || name === '') {
      throw new Error(`trusted entry ${index}: name is required and must not be empty`)
    }
    if (!isNodeName(name)) {
      throw new Error(
        `trusted ${labelOf(index, name)}: name ${JSON.stringify(name)} must be lowercase letters, digits, ".", "_" and "-"`,
      )
    }
    if (keys.some((existing) => existing.name === name)) {
      throw new Error(
        `trusted ${labelOf(index, name)}: duplicate name, already used by a trusted entry`,
      )
    }
    const raw = parsePublicKey(entry.key)
    if (raw === undefined) {
      throw new Error(
        `trusted ${labelOf(index, name)}: key must be ${ED25519_PREFIX} followed by ${KEY_HEX_LEN} lowercase hex characters`,
      )
    }
    if (keys.some((existing) => existing.key === entry.key)) {
      throw new Error(
        `trusted ${labelOf(index, name)}: duplicate public key, already trusted by an earlier entry`,
      )
    }
    keys.push({ name, key: entry.key, raw })
  }
  return keys
}

/**
 * Find the trusted entry for a presented key.
 * @param trusted - parsed trust list.
 * @param raw - raw public key bytes from the node.
 * @returns the matching entry, compared in constant time.
 */
export function findTrustedKey(
  trusted: readonly TrustedKey[],
  raw: Buffer,
): TrustedKey | undefined {
  for (const entry of trusted) {
    if (entry.raw.length === raw.length && timingSafeEqual(entry.raw, raw)) return entry
  }
  return undefined
}

/** Fresh 32-byte challenge nonce. */
export function createNonce(): Buffer {
  return randomBytes(NONCE_BYTES)
}

/**
 * Encode raw bytes as the standard padded base64 the wire uses.
 * @param raw - nonce or signature bytes.
 */
export function encodeBase64(raw: Buffer): string {
  return raw.toString('base64')
}

/**
 * Decode a signature from the wire.
 * @param text - standard padded base64 of 64 raw bytes.
 * @returns signature bytes, or undefined for wrong length, non-canonical
 *   padding, or non-base64 characters.
 */
export function decodeSignature(text: string): Buffer | undefined {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return undefined
  const raw = Buffer.from(text, 'base64')
  if (raw.length !== SIGNATURE_BYTES) return undefined
  if (raw.toString('base64') !== text) return undefined
  return raw
}

/**
 * Build the bytes a node signs during the handshake.
 * @param nonce - the challenge nonce bytes.
 * @param nodeId - node identity exactly as `hello` presented it.
 * @param protocolVersion - version exactly as `hello` presented it.
 */
export function authPayload(nonce: Buffer, nodeId: string, protocolVersion: string): Buffer {
  return Buffer.concat([nonce, Buffer.from(nodeId, 'utf8'), Buffer.from(protocolVersion, 'utf8')])
}

/**
 * Verify one handshake signature.
 * @param publicKey - raw 32-byte public key.
 * @param payload - bytes the node was asked to sign.
 * @param signature - decoded 64-byte signature.
 * @returns whether the signature verifies; unparseable keys are simply false.
 */
export function verifyAuth(publicKey: Buffer, payload: Buffer, signature: Buffer): boolean {
  try {
    return verify(null, payload, publicKeyObject(publicKey), signature)
  } catch {
    return false
  }
}
