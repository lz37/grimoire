/**
 * The shared line window through comma-separated selectors.
 *
 * A read view's grammar is split by `sigil` and interpreted here: this file
 * pins what a list of spans asks for, how descending and touching spans are
 * normalized, and what the footer says when the returned lines are not one
 * contiguous block. The resources themselves are covered elsewhere.
 */
import { describe, expect, it } from 'vitest'
import type { ReadPlanBase } from '#src/tools/read/types'
import { formatReadOutput, frameOf, windowText } from '#src/tools/read/window'

const TEXT = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n')

/** One docs plan asking for an exact selector window. */
function plan(selector?: string): ReadPlanBase {
  return { uri: 'res://docs', selector, offset: 1, limit: 2000 }
}

/** The line numbers one window returned, in order. */
function numbers(value: { lines: { number: number }[] }): number[] {
  return value.lines.map((line) => line.number)
}

describe('windowText with comma-separated ranges', () => {
  it('returns non-contiguous lines and keeps the resource total', () => {
    const value = windowText(plan(':1-2,5-6'), TEXT, 'text/plain')

    expect(numbers(value)).toEqual([1, 2, 5, 6])
    expect(value.lines.map((line) => line.text)).toEqual(['line 1', 'line 2', 'line 5', 'line 6'])
    expect(value.offset).toBe(1)
    expect(value.totalLines).toBe(20)
    expect(value.path).toBe('res://docs')
  })

  it('labels each returned span in the footer', () => {
    const value = windowText(plan(':1-2,5-6'), TEXT, 'text/plain')
    const rendered = formatReadOutput(frameOf(value, 2000, true), '')

    expect(rendered).toContain('(Showing lines 1-2, 5-6 of 20. Use offset=7 to continue.)')
    expect(rendered).toContain('1: line 1')
    expect(rendered).toContain('6: line 6')
    expect(rendered).not.toContain('3: line 3')
  })

  it('normalizes descending and merges touching spans', () => {
    const descending = windowText(plan(':5-4,1'), TEXT, 'text/plain')
    expect(numbers(descending)).toEqual([1, 4, 5])
    expect(descending.offset).toBe(1)

    const touching = windowText(plan(':1-2,3-4'), TEXT, 'text/plain')
    expect(numbers(touching)).toEqual([1, 2, 3, 4])

    const overlapping = windowText(plan(':8-12,6-9'), TEXT, 'text/plain')
    expect(numbers(overlapping)).toEqual([6, 7, 8, 9, 10, 11, 12])
  })

  it('keeps the single-span forms list-shaped too', () => {
    expect(numbers(windowText(plan(':1,2'), TEXT, 'text/plain'))).toEqual([1, 2])
    expect(numbers(windowText(plan(':5-'), TEXT, 'text/plain'))).toEqual([
      5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ])
    expect(numbers(windowText(plan(':5+2'), TEXT, 'text/plain'))).toEqual([5, 6])
  })

  it('rejects a selector outside the grammar instead of reading a literal name', () => {
    expect(() => windowText(plan(':0,5'), TEXT, 'text/plain')).toThrow(/not a line selector/u)
    expect(() => windowText(plan(':1,9007199254740993'), TEXT, 'text/plain')).toThrow(
      /not a line selector/u,
    )
    expect(() => windowText(plan(':5+0'), TEXT, 'text/plain')).toThrow(/not a line selector/u)
    expect(() => windowText(plan(':-5,7'), TEXT, 'text/plain')).toThrow(/not a line selector/u)
  })
})
