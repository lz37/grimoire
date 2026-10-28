/**
 * ULID generation for request correlation ids.
 *
 * A ULID is 26 Crockford base32 characters: ten characters of millisecond
 * timestamp followed by sixteen characters of randomness. Lexicographic order
 * follows issue time, which makes logs readable; the 80 random bits are what
 * make the id unique, and correlation only ever needs uniqueness — never order
 * or monotonicity inside one millisecond.
 *
 * Generated locally rather than pulled from a package because correlation ids
 * sit on the wire, so the exact encoding is part of this repository's contract
 * and is covered by `test/ulid.test.js`.
 */
import { randomFillSync } from 'node:crypto'

/** Crockford base32 alphabet in ULID encoding order. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** Characters holding the 48-bit millisecond timestamp. */
const TIME_CHARS = 10
/** Characters holding the 80-bit random suffix. */
const RANDOM_CHARS = 16
/** Raw random bytes behind the 80-bit suffix. */
const RANDOM_BYTES = 10
/** Largest millisecond timestamp a ULID can carry. */
const MAX_TIME_MS = 2 ** 48 - 1

/** Length of every generated ULID, in characters. */
export const ULID_LENGTH = TIME_CHARS + RANDOM_CHARS

/** Fixed-width big-endian base32 of one nonnegative integer. */
function encode(value: bigint, length: number): string {
  const chars: string[] = Array.from({ length }, () => '')
  let rest = value
  for (let index = length - 1; index >= 0; index -= 1) {
    chars[index] = ALPHABET[Number(rest & 31n)]
    rest >>= 5n
  }
  return chars.join('')
}

/** Fresh 80-bit random value for the suffix. */
function randomValue(): bigint {
  const bytes = randomFillSync(new Uint8Array(RANDOM_BYTES))
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

/**
 * Generate one ULID for the given instant.
 * @param now - millisecond timestamp, defaulting to the current clock.
 * @returns 26 characters of Crockford base32.
 * @throws RangeError when the timestamp does not fit the 48-bit field.
 */
export function createUlid(now: number = Date.now()): string {
  const ms = Math.trunc(now)
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIME_MS) {
    throw new RangeError(`ulid timestamp out of range: ${String(now)}`)
  }
  return encode(BigInt(ms), TIME_CHARS) + encode(randomValue(), RANDOM_CHARS)
}
