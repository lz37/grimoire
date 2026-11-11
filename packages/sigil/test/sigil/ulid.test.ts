import { describe, expect, it } from 'vitest'

import { createUlid, ULID_LENGTH } from '#sigil/sigil/ulid'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** Decode the ten-character timestamp prefix back into milliseconds. */
function decodeTime(id: string): number {
  let value = 0n
  for (const char of id.slice(0, 10)) value = value * 32n + BigInt(ALPHABET.indexOf(char))
  return Number(value)
}

describe('ULID', () => {
  it('encodes 26 Crockford base32 characters', () => {
    const id = createUlid(1_700_000_000_000)
    expect(id).toHaveLength(ULID_LENGTH)
    expect(id).toMatch(ULID)
  })

  it('the prefix round-trips the millisecond timestamp', () => {
    expect(decodeTime(createUlid(0))).toBe(0)
    expect(decodeTime(createUlid(1_700_000_000_000))).toBe(1_700_000_000_000)
  })

  it('ids issued for one instant still differ, because the suffix is random', () => {
    const ids = new Set<string>()
    for (let index = 0; index < 512; index += 1) ids.add(createUlid(1_700_000_000_000))
    expect(ids.size).toBe(512)
    for (const id of ids) expect(decodeTime(id)).toBe(1_700_000_000_000)
  })

  it('rejects instants that do not fit the 48-bit field', () => {
    expect(() => createUlid(-1)).toThrow(RangeError)
    expect(() => createUlid(2 ** 48)).toThrow(RangeError)
    expect(() => createUlid(Number.NaN)).toThrow(RangeError)
  })
})
