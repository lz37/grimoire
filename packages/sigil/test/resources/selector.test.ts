import { describe, expect, it } from 'vitest'
import { parsePathSelector } from '#sigil/resources/selector'

describe('parsePathSelector', () => {
  it('splits every documented form and computes nothing from it', () => {
    // What the suffix names belongs to the reader; the split exists so a
    // resource-specific parse sees only the address it has to resolve.
    expect(parsePathSelector('res://node/dev/description:120-180')).toEqual({
      path: 'res://node/dev/description',
      selector: ':120-180',
    })
    expect(parsePathSelector('res://node/dev/description:50+150')).toEqual({
      path: 'res://node/dev/description',
      selector: ':50+150',
    })
    expect(parsePathSelector('res://node/dev/description:50')).toEqual({
      path: 'res://node/dev/description',
      selector: ':50',
    })
    expect(parsePathSelector('res://node/dev/description:50-')).toEqual({
      path: 'res://node/dev/description',
      selector: ':50-',
    })
    expect(parsePathSelector('res://node/dev/description:-60')).toEqual({
      path: 'res://node/dev/description',
      selector: ':-60',
    })
    expect(parsePathSelector('res://node/dev/description:raw')).toEqual({
      path: 'res://node/dev/description',
      selector: ':raw',
    })
    expect(parsePathSelector('res://node/dev/description:')).toEqual({
      path: 'res://node/dev/description',
      selector: ':',
    })
    // A descending range is legal on the wire; the reader normalizes it.
    expect(parsePathSelector('res://fs/a/abs/x.ts:180-120')).toEqual({
      path: 'res://fs/a/abs/x.ts',
      selector: ':180-120',
    })
  })

  it('never mistakes a Windows drive colon or a colon mid-path for a selector', () => {
    expect(parsePathSelector('res://fs/w/abs/C:/work')).toBeUndefined()
    expect(parsePathSelector('C:/work/x.ts')).toBeUndefined()
    // The suffix after the drive path is still a selector: the trailing colon
    // is the one with no slash after it.
    expect(parsePathSelector('res://fs/w/abs/C:/work/x.ts:raw')).toEqual({
      path: 'res://fs/w/abs/C:/work/x.ts',
      selector: ':raw',
    })
    expect(parsePathSelector('/home/a:b/c.txt')).toBeUndefined()
  })

  it('leaves an unrecognized suffix in the literal name', () => {
    expect(parsePathSelector('/home/x.ts:0')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:1-0')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:notes')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:12 34')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:9007199254740993')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts')).toBeUndefined()
    // A selector with nothing before it is not a selector.
    expect(parsePathSelector(':raw')).toBeUndefined()
    expect(parsePathSelector('')).toBeUndefined()
  })
})
