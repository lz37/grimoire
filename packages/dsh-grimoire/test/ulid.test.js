import assert from 'node:assert/strict'
import test from 'node:test'
import { createUlid, ULID_LENGTH } from '../lib/ulid.js'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** Decode the ten-character timestamp prefix back into milliseconds. */
function decodeTime(id) {
  let value = 0n
  for (const char of id.slice(0, 10)) value = value * 32n + BigInt(ALPHABET.indexOf(char))
  return Number(value)
}

test('encodes 26 Crockford base32 characters', () => {
  const id = createUlid(1_700_000_000_000)
  assert.equal(id.length, ULID_LENGTH)
  assert.match(id, ULID)
})

test('the prefix round-trips the millisecond timestamp', () => {
  assert.equal(decodeTime(createUlid(0)), 0)
  assert.equal(decodeTime(createUlid(1_700_000_000_000)), 1_700_000_000_000)
})

test('ids issued for one instant still differ, because the suffix is random', () => {
  const ids = new Set()
  for (let index = 0; index < 512; index += 1) ids.add(createUlid(1_700_000_000_000))
  assert.equal(ids.size, 512)
  for (const id of ids) assert.equal(decodeTime(id), 1_700_000_000_000)
})

test('rejects instants that do not fit the 48-bit field', () => {
  assert.throws(() => createUlid(-1), RangeError)
  assert.throws(() => createUlid(2 ** 48), RangeError)
  assert.throws(() => createUlid(Number.NaN), RangeError)
})
