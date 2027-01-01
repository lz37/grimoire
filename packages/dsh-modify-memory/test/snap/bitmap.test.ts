import { setImmediate } from 'node:timers'
import { inflateSync } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import { renderPages } from '#modify-memory/snap/bitmap'

const bounds = { width: 128, height: 96, maxPages: 3, maxPageBytes: 4096, maxBytes: 8192 }

function decode(bytes: Buffer): { readonly pixels: Buffer; readonly stride: number } {
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  expect(bytes[24]).toBe(1)
  expect(bytes[25]).toBe(0)
  const stride = bytes.readUInt32BE(16) / 8 + 1
  const length = bytes.readUInt32BE(33)
  expect(bytes.toString('ascii', 37, 41)).toBe('IDAT')
  return { pixels: inflateSync(bytes.subarray(41, 41 + length)), stride }
}

describe('Snap optical rendering', () => {
  it('draws real, distinct Latin and CJK bitmap glyphs in the same line', async () => {
    const { pages } = await renderPages('A\u4e2d\u6587', bounds, new AbortController().signal)
    const first = pages[0]
    expect(first).toBeDefined()
    if (!first) return
    const { pixels, stride } = decode(first.bytes)
    const row = pixels.subarray(20 * stride, 21 * stride)
    // Known ink patterns for the fourth glyph scanline below the baseline origin.
    expect(row.subarray(3, 8)).toEqual(Buffer.from([0xe7, 0xc0, 0x07, 0xef, 0xef]))
  })

  it('wraps a long CJK line into real subsequent pages without exceeding bounds', async () => {
    const source = '\u4e2d\u6587'.repeat(400)
    const result = await renderPages(source, bounds, new AbortController().signal)
    expect(result.pages).toHaveLength(3)
    expect(result.complete).toBe(false)
    const last = result.pages.at(-1)
    if (!last) throw new Error('Expected a third raster page')
    const { pixels, stride } = decode(last.bytes)
    expect(pixels.subarray(20 * stride + 3, 20 * stride + 5)).toEqual(Buffer.from([0xc0, 0x07]))
    expect(
      await renderPages(source, { ...bounds, maxBytes: 64 }, new AbortController().signal),
    ).toEqual({
      pages: [],
      complete: false,
    })
  })

  it('stops when aborted during rendering and preserves the abort reason', async () => {
    const controller = new AbortController()
    const reason = new Error('render cancelled')
    const rendering = renderPages('\u4e2d'.repeat(9000), bounds, controller.signal)
    setImmediate(() => controller.abort(reason))
    await expect(rendering).rejects.toBe(reason)
  })
})
