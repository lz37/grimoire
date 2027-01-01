import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflate, gunzip } from 'node:zlib'

// Unifont reader and one-bit PNG encoding adapted from dsh-snapcompact.
// See THIRD_PARTY_NOTICES.md for the upstream version and permission notice.
const FONT = new URL('../../assets/fonts/unifont_all-18.0.01.hex.gz', import.meta.url)
const unzip = promisify(gunzip)
const compress = promisify(deflate)
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const margin = 16
const glyphHeight = 16
const lineHeight = 20

interface Font {
  readonly hex: string
  readonly glyphs: Uint32Array
}

let loaded: Promise<Font> | undefined

async function loadFont(): Promise<Font> {
  const zip = await readFile(FONT)
  const hex = (await unzip(zip, { maxOutputLength: 16 * 1024 * 1024 })).toString('ascii')
  const glyphs = new Uint32Array(0x110000)
  for (let at = 0; at < hex.length;) {
    const colon = hex.indexOf(':', at)
    const newline = hex.indexOf('\n', colon)
    const width = (newline - colon - 1) / (2 * glyphHeight)
    const code = Number.parseInt(hex.slice(at, colon), 16)
    if (!Number.isInteger(width) || width < 1 || width > 4 || !(code < glyphs.length))
      throw new Error('Invalid bundled Unifont record')
    glyphs[code] = (colon + 1) * 8 + width
    at = newline + 1
  }
  return { hex, glyphs }
}

function chunk(type: string, body: Buffer): Buffer {
  const output = Buffer.allocUnsafe(12 + body.byteLength)
  output.writeUInt32BE(body.byteLength)
  output.write(type, 4, 4, 'ascii')
  body.copy(output, 8)
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4)
  return output
}

async function png(width: number, height: number, scanlines: Buffer): Promise<Buffer> {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 1 // grayscale (color type 0), one bit per pixel
  const compressed = await compress(scanlines, { level: 3 })
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function* textGlyphs(text: string, font: Font): Generator<number> {
  for (const char of text) {
    if (char === '\n') {
      yield 0
      continue
    }
    const code = char.codePointAt(0) ?? 0
    const glyph = font.glyphs[code] ?? 0
    if (glyph && code >= 32 && !(code >= 127 && code <= 159) && !/\p{Cf}|\p{M}/u.test(char)) {
      yield glyph
    } else {
      for (const ascii of `\\u{${code.toString(16)}}`) yield font.glyphs[ascii.charCodeAt(0)] ?? 0
    }
  }
}

function nibble(code: number): number {
  return code <= 57 ? code - 48 : (code & 31) + 9
}

export interface Page {
  readonly width: number
  readonly height: number
  readonly bytes: Buffer
}

export interface PageBounds {
  readonly width: number
  readonly height: number
  readonly maxPages: number
  readonly maxPageBytes: number
  readonly maxBytes: number
}

/** Rasterize bounded, wrapped text at the font's native pixel size. No browser or host font. */
export async function renderPages(
  text: string,
  bounds: PageBounds,
  signal: AbortSignal,
): Promise<{ pages: Page[]; complete: boolean }> {
  signal.throwIfAborted()
  const pages: Page[] = []
  const { width, height } = bounds
  if (!text || bounds.maxPages < 1 || width < 64 || height < 48 || width % 8 !== 0)
    return { pages, complete: false }
  const font = await (loaded ??= loadFont())
  const source = textGlyphs(text, font)
  const stride = width / 8 + 1
  const left = margin / 8 + 1
  const right = stride - margin / 8
  let current = source.next()
  let bytesLeft = bounds.maxBytes
  while (!current.done && pages.length < bounds.maxPages) {
    // oxlint-disable-next-line no-await-in-loop -- Yield between pages so cancellation can stop rasterization before the next page.
    await setImmediate(undefined, { signal }).catch((error: unknown) => {
      signal.throwIfAborted()
      throw error
    })
    const raster = Buffer.alloc(stride * height, 255)
    let x = left
    let y = margin
    while (!current.done) {
      const glyph = current.value
      const glyphWidth = glyph & 7
      if (glyph === 0 || x + glyphWidth > right) {
        if (glyph === 0) current = source.next()
        if (y + lineHeight + glyphHeight + margin > height) break
        x = left
        y += lineHeight
        if (glyph === 0) continue
      }
      let at = glyph >>> 3
      for (let row = 0; row < glyphHeight; row++) {
        let dest = (y + row) * stride + x
        for (let i = 0; i < glyphWidth; i++) {
          const ink = (nibble(font.hex.charCodeAt(at)) << 4) | nibble(font.hex.charCodeAt(at + 1))
          raster[dest++] = 255 ^ ink
          at += 2
        }
      }
      x += glyphWidth
      current = source.next()
    }
    const usedHeight = y + glyphHeight + margin
    for (let row = 0; row < usedHeight; row++) raster[row * stride] = 0 // PNG filter None
    // oxlint-disable-next-line no-await-in-loop -- The encoded size determines whether another page fits the byte budget.
    const data = await png(width, usedHeight, raster.subarray(0, stride * usedHeight))
    signal.throwIfAborted()
    if (data.byteLength > Math.min(bytesLeft, bounds.maxPageBytes))
      return { pages, complete: false }
    pages.push({ width, height: usedHeight, bytes: data })
    bytesLeft -= data.byteLength
  }
  return { pages, complete: current.done === true }
}
