/**
 * Preview and wrapping boundaries: a byte cut must not claim unseen lines, and
 * an overlong UTF-8 line must be split without leaving half a surrogate pair.
 */
import { describe, expect, it } from 'vitest'
import { prepareResultText, RESULT_LINE_MAX_BYTES, resultPreview } from '#arcanist/results/preview'

describe('result preview', () => {
  it('reports the line where a byte cut actually stopped', () => {
    const text = Array.from({ length: 301 }, () => 'x'.repeat(300)).join('\n')
    const preview = resultPreview(text, 'res://result/id')
    expect(preview).toMatch(/Output truncated: showing lines 1-\d+ of 301\./u)
    const next = /Read more: res:\/\/result\/id:(\d+)-(\d+)/u.exec(preview)
    expect(next).not.toBeNull()
    const first = Number(next?.[1])
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThanOrEqual(301)
  })

  it('does not skip the line after a newline-aligned byte cut', () => {
    const text = [
      'x'.repeat(65535),
      ...Array.from({ length: 300 }, (_, i) => `line ${i + 2}`),
    ].join('\n')
    const preview = resultPreview(text, 'res://result/id')
    expect(preview).toContain('Output truncated: showing lines 1-1 of 301.')
    expect(preview).toContain('Read more: res://result/id:2-301')
  })

  it('wraps an overlong line into readable chunks without splitting a surrogate', () => {
    const text = 'a'.repeat(RESULT_LINE_MAX_BYTES - 1) + '😀' + 'b'.repeat(100)
    const wrapped = prepareResultText(text)
    const lines = wrapped.split('\n')
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) {
      const last = line.charCodeAt(line.length - 1)
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
    }
  })

  it('leaves short text untouched', () => {
    expect(prepareResultText('one\ntwo')).toBe('one\ntwo')
  })
})
