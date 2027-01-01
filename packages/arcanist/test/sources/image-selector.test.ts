import { describe, expect, it } from 'vitest'

import { imageTransform, parseImageSelector } from '#arcanist/selection/core'

/** The refusal every malformed image token carries. */
function malformed(token: string) {
  return {
    code: 'bad_frame',
    data: { reason: 'invalid_selector', field: 'selector', token, action: 'read.img' },
  }
}

describe('image selector', () => {
  it('is not an image read without an image token', () => {
    expect(parseImageSelector(undefined)).toEqual({ image: false })
    expect(parseImageSelector([])).toEqual({ image: false })
    expect(parseImageSelector(['1-20', 'raw'])).toEqual({ image: false })
    // Only the image grammar's own spelling is an image token; anything else is
    // the text grammar's problem, not this parser's.
    expect(parseImageSelector(['image'])).toEqual({ image: false })
  })

  it('reads a plain img as the file itself', () => {
    expect(parseImageSelector(['img'])).toEqual({ image: true })
  })

  it('carries one rect as zero-based pixel dimensions', () => {
    expect(parseImageSelector(['img:rect=10,20,30,40'])).toEqual({
      image: true,
      transform: { kind: 'rect', x: 10, y: 20, width: 30, height: 40 },
    })
    expect(parseImageSelector(['img:rect=0,0,1,1'])).toEqual({
      image: true,
      transform: { kind: 'rect', x: 0, y: 0, width: 1, height: 1 },
    })
    // The wire stores pixel counts as unsigned 32-bit fields.
    expect(parseImageSelector(['img:rect=4294967295,0,1,1'])).toEqual({
      image: true,
      transform: { kind: 'rect', x: 4_294_967_295, y: 0, width: 1, height: 1 },
    })
  })

  it('carries one scale as a finite factor above zero', () => {
    expect(parseImageSelector(['img:scale=0.5'])).toEqual({
      image: true,
      transform: { kind: 'scale', scale: 0.5 },
    })
    expect(parseImageSelector(['img:scale=1'])).toEqual({
      image: true,
      transform: { kind: 'scale', scale: 1 },
    })
    expect(parseImageSelector(['img:scale=2.25'])).toEqual({
      image: true,
      transform: { kind: 'scale', scale: 2.25 },
    })
  })

  it('refuses an image token mixed with any other token', () => {
    const cases = [
      ['img', 'raw'],
      ['raw', 'img'],
      ['img', '1-2'],
      ['folded:1-2', 'img'],
    ]
    for (const selector of cases) {
      expect(() => parseImageSelector(selector)).toThrow(
        expect.objectContaining({
          code: 'bad_frame',
          data: {
            reason: 'selector_unsupported',
            field: 'selector',
            kind: 'img_combined',
            action: 'read.img',
            accepted: ['img'],
          },
        }),
      )
    }
  })

  it('refuses more than one image token as a conflict', () => {
    const cases = [
      ['img', 'img:scale=0.5'],
      ['img:rect=0,0,1,1', 'img:scale=0.5'],
      ['img', 'img'],
    ]
    for (const selector of cases) {
      expect(() => parseImageSelector(selector)).toThrow(
        expect.objectContaining({
          code: 'bad_frame',
          data: {
            reason: 'selector_unsupported',
            field: 'selector',
            kind: 'img_conflict',
            action: 'read.img',
            accepted: ['img'],
          },
        }),
      )
    }
  })

  it('refuses a rect the wire cannot represent', () => {
    const cases = [
      'img:rect=1,2,3',
      'img:rect=1,2,3,4,5',
      'img:rect=',
      'img:rect=-1,0,1,1',
      'img:rect=0,0,0,1',
      'img:rect=0,0,1,0',
      'img:rect=1.5,0,1,1',
      'img:rect= 1,0,1,1',
      'img:rect=1,0,1,1 ',
      'img:rect=4294967296,0,1,1',
      'img:crop=0,0,1,1',
      'img:rect',
    ]
    for (const token of cases) {
      expect(() => parseImageSelector([token])).toThrow(expect.objectContaining(malformed(token)))
      expect(() => parseImageSelector([token])).toThrow(token)
    }
  })

  it('refuses a scale that is not a finite decimal above zero', () => {
    const cases = [
      'img:scale=',
      'img:scale=0',
      'img:scale=-0.5',
      'img:scale=+0.5',
      'img:scale=NaN',
      'img:scale=Infinity',
      'img:scale=1e3',
      'img:scale=.5',
      'img:scale=1.',
      'img:scale=0.5.5',
      'img:scale=0,5',
      'img:scale',
    ]
    for (const token of cases) {
      expect(() => parseImageSelector([token])).toThrow(expect.objectContaining(malformed(token)))
      expect(() => parseImageSelector([token])).toThrow(token)
    }
  })
})

describe('image-mode transform', () => {
  it('carries one token transform and stays raw without one', () => {
    expect(imageTransform(undefined)).toBeUndefined()
    expect(imageTransform([])).toBeUndefined()
    expect(imageTransform(['img'])).toBeUndefined()
    expect(imageTransform(['img:rect=1,2,3,4'])).toEqual({
      kind: 'rect',
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    })
    expect(imageTransform(['img:scale=0.5'])).toEqual({ kind: 'scale', scale: 0.5 })
  })

  it('refuses a text selector in image mode before anything is read', () => {
    for (const selector of [['1-2'], ['raw'], ['img', 'raw']]) {
      expect(() => imageTransform(selector)).toThrow(
        expect.objectContaining({
          code: 'bad_frame',
          data: {
            reason: 'selector_unsupported',
            field: 'selector',
            kind: 'img_combined',
            action: 'read.img',
            accepted: ['img'],
          },
        }),
      )
    }
  })
})
