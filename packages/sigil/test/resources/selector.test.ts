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

  it('recognizes an explicit image suffix and nothing that merely starts like one', () => {
    // `:img` is the one image form: the splitter still computes nothing, so the
    // resource parse can try the literal file first and only then render.
    expect(parsePathSelector('res://fs/a/abs/cover.png:img')).toEqual({
      path: 'res://fs/a/abs/cover.png',
      selector: ':img',
    })
    expect(parsePathSelector('/home/cover.png:img')).toEqual({
      path: '/home/cover.png',
      selector: ':img',
    })
    // A trailing suffix has to be the whole grammar; a filename that merely
    // contains those letters keeps its colon and stays a literal name.
    expect(parsePathSelector('/home/cover.png:image')).toBeUndefined()
    expect(parsePathSelector('/home/cover.png:img2')).toBeUndefined()
    expect(parsePathSelector('/home/cover.png:img,4')).toBeUndefined()
    // A drive colon still never matches, while the real suffix after it does.
    expect(parsePathSelector('C:/work/cover.png:img')).toEqual({
      path: 'C:/work/cover.png',
      selector: ':img',
    })
  })

  it('splits comma-separated line spans without normalizing them', () => {
    expect(parsePathSelector('/home/x.ts:5-16,960-973')).toEqual({
      path: '/home/x.ts',
      selector: ':5-16,960-973',
    })
    expect(parsePathSelector('/home/x.ts:1,2')).toEqual({ path: '/home/x.ts', selector: ':1,2' })
    expect(parsePathSelector('/home/x.ts:5-')).toEqual({ path: '/home/x.ts', selector: ':5-' })
    expect(parsePathSelector('/home/x.ts:5+2')).toEqual({ path: '/home/x.ts', selector: ':5+2' })
    // Descending and overlapping chunks are legal on the wire; the reader
    // normalizes and merges them, so the splitter must not rewrite them.
    expect(parsePathSelector('/home/x.ts:16-5,973-960')).toEqual({
      path: '/home/x.ts',
      selector: ':16-5,973-960',
    })
    expect(parsePathSelector('res://node/dev/description:1-2,4')).toEqual({
      path: 'res://node/dev/description',
      selector: ':1-2,4',
    })
  })

  it('leaves a comma list with a zero, overflow, or unsupported chunk literal', () => {
    expect(parsePathSelector('/home/x.ts:0,5')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:5-16,0')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:5+0')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:1,9007199254740993')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:5-16,')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:5-16,,7')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:5, 7')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:notes,5')).toBeUndefined()
    // A tail needs the source length, so `:-N` cannot join a comma list.
    expect(parsePathSelector('/home/x.ts:-5,7')).toBeUndefined()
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
