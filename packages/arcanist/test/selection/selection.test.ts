import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLines } from '#arcanist/selection/lines'
import { assertNoSelector, assertSelector } from '#arcanist/selection/schema'

import cases from '../../../../conformance/selector-cases.json' with { type: 'json' }

/** The one window an absent selector names, shared by every reading action. */
const DEFAULT_WINDOW = 2000

/** The typed failure one consumer call raised. */
function failureOf(run: () => unknown): CoreError {
  try {
    run()
  } catch (error) {
    if (error instanceof CoreError) return error
    throw error
  }
  throw new Error('the core accepted an invalid selector')
}

/** The logical lines one page served, read back from its `N:` gutter. */
function servedLines(text: string): number[] {
  const lines: number[] = []
  for (const row of text.split('\n')) {
    const match = /^(\d+):/u.exec(row)
    if (match !== null) lines.push(Number(match[1]))
  }
  return lines
}

/** A body of numbered one-word lines, one per logical line. */
function bodyOf(total: number): string {
  return `${Array.from({ length: total }, (_, index) => String(index + 1)).join('\n')}\n`
}

describe('selector grammar', () => {
  it('matches the shared core corpus as line pages', () => {
    for (const entry of cases) {
      const page = readLines(bodyOf(entry.total), entry.tokens, READ_CAPABILITIES['read.text'])
      const expected = entry.spans.flatMap(([start, end]) =>
        Array.from({ length: end - start + 1 }, (_, offset) => start + offset),
      )
      expect(servedLines(page.text), entry.name).toEqual(expected)
      expect(page.totalLines, entry.name).toBe(entry.total)
    }
  })

  it('selects closed, open, tail, count and single ranges', () => {
    const body = 'a\nb\nc\nd\ne\n'
    const selected = (selector: string[]) =>
      readLines(body, selector, READ_CAPABILITIES['read.text']).text

    expect(selected(['2-4'])).toBe('2:b\n3:c\n4:d')
    expect(selected(['3-'])).toBe('3:c\n4:d\n5:e')
    expect(selected(['-2'])).toBe('4:d\n5:e')
    expect(selected(['2+2'])).toBe('2:b\n3:c')
    expect(selected(['4'])).toBe('4:d')
  })

  it('merges overlapping ranges and preserves source order', () => {
    const page = readLines('a\nb\nc\nd\n', ['4-4', '1-2', '2-3'], READ_CAPABILITIES['read.text'])
    expect(page.text).toBe('1:a\n2:b\n3:c\n4:d')
    expect(page.totalLines).toBe(4)
    expect(page.truncated).toBe(false)
  })

  it('keeps a tail and an open range relative to the source total', () => {
    const page = readLines(bodyOf(10), ['-3', '2+2'], READ_CAPABILITIES['read.text'])
    expect(servedLines(page.text)).toEqual([2, 3, 8, 9, 10])
  })

  it('accepts leading zeroes like the node grammar', () => {
    const page = readLines('a\nb\nc\n', ['02-03'], READ_CAPABILITIES['read.text'])
    expect(page.text).toBe('2:b\n3:c')
  })

  it('continues after the default line window', () => {
    const page = readLines(bodyOf(2001), undefined, READ_CAPABILITIES['global.read'])
    expect(page.lastLine).toBe(2000)
    expect(page.truncated).toBe(true)
    expect(page.nextSelector).toEqual(['folded:2001-2001'])
  })

  it('opens a file read on folded:1-2000 and accepts folded ranges', () => {
    const text = `${Array.from({ length: 301 }, (_, index) => `line ${index + 1}`).join('\n')}\n`
    const page = readLines(text, undefined, READ_CAPABILITIES['read.text'])
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(301)
    expect(page.totalLines).toBe(301)
    expect(page.truncated, '2000 folded lines cover 301 short lines').toBe(false)
    expect(page.nextSelector).toBeUndefined()

    const cut = readLines(`${'x'.repeat(250)}\n`, ['folded:2-2'], READ_CAPABILITIES['read.text'])
    expect(cut.text).toBe(`↳${'x'.repeat(10)}`)
    expect(cut.lastLine).toBe(1)

    const mixed = failureOf(() =>
      readLines('a\n', ['1-1', 'folded:1-1'], READ_CAPABILITIES['read.text']),
    )
    expect(mixed.data).toMatchObject({
      reason: 'selector_unsupported',
      kind: 'mixed_units',
      action: 'read.text',
    })
  })

  it('pages node_info in folded coordinates past 300 lines', () => {
    const page = readLines(bodyOf(301), undefined, READ_CAPABILITIES['node.info'])
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(301)
    expect(page.totalLines).toBe(301)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()
    expect(page.text.endsWith('301:301')).toBe(true)
  })

  it('defaults a logical action to folded:1-2000 and continues in folded', () => {
    const page = readLines(bodyOf(2001), undefined, READ_CAPABILITIES['mcp.tool_describe'])
    expect(page.lastLine).toBe(2000)
    expect(page.totalLines).toBe(2001)
    expect(page.truncated).toBe(true)
    expect(page.nextSelector).toEqual(['folded:2001-2001'])
  })

  it('serves a folded range that cuts inside one logical line', () => {
    const text = `${'x'.repeat(250)}\n`
    const page = readLines(text, ['folded:2-2'], READ_CAPABILITIES['node.info'])
    expect(page.text).toBe(`↳${'x'.repeat(10)}`)
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(1)
    expect(page.totalLines).toBe(1)
    expect(page.truncated).toBe(false)
  })

  it('refuses mixed coordinates and raw with folded ranges', () => {
    const mixed = failureOf(() =>
      readLines('a\nb\n', ['1-2', 'folded:1-1'], READ_CAPABILITIES['node.info']),
    )
    expect(mixed.code).toBe('bad_frame')
    expect(mixed.data).toMatchObject({
      reason: 'selector_unsupported',
      field: 'selector',
      kind: 'mixed_units',
      token: 'folded:1-1',
      action: 'node.info',
    })

    const rawFolded = failureOf(() =>
      readLines('a\n', ['raw', 'folded:1-1'], READ_CAPABILITIES['node.info']),
    )
    expect(rawFolded.data).toMatchObject({
      reason: 'selector_unsupported',
      kind: 'raw_folded',
      action: 'node.info',
    })
  })

  it('serves folded ranges on every reading capability', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const page = readLines('one\ntwo\nthree', ['folded:1-2'], capability)
      expect(page.text, capability.action).toBe('1:one\n2:two')
      expect(page.nextSelector, capability.action).toEqual(['folded:3-3'])
      expect(page.totalLines, capability.action).toBe(3)
    }
  })

  it('reads a raw-only logical selector as unnumbered logical lines', () => {
    const page = readLines('a\nb\n', ['raw'], READ_CAPABILITIES['node.info'])
    expect(page.text).toBe('a\nb')
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(2)
    expect(page.totalLines).toBe(2)
    expect(page.truncated).toBe(false)
  })

  it('refuses an image token on every text action with img_unsupported', () => {
    for (const capability of [
      READ_CAPABILITIES['node.info'],
      READ_CAPABILITIES['mcp.tool_describe'],
      READ_CAPABILITIES['result.read'],
      READ_CAPABILITIES['node.list'],
    ]) {
      for (const token of ['img', 'img:rect=0,0,1,1', 'img:scale=2']) {
        const error = failureOf(() => assertSelector(capability, [token]))
        expect(error.code, capability.action).toBe('bad_frame')
        expect(error.data, `${capability.action} ${token}`).toMatchObject({
          reason: 'selector_unsupported',
          field: 'selector',
          kind: 'img_unsupported',
          token,
          action: capability.action,
        })
      }
    }
  })

  it('serves a large explicit range whole, with the continuation in the next selector', () => {
    const body = `${'x'.repeat(70_000)}\nlast\n`
    const page = readLines(body, ['1-2'], READ_CAPABILITIES['global.read'])
    expect(page.text.startsWith('1:x')).toBe(true)
    expect(page.text.endsWith('2:last')).toBe(true)
    // The line is folded at 240 graphemes; the whole explicit range is served.
    expect(page.text).toContain('\n↳')
    expect(Buffer.byteLength(page.text, 'utf8')).toBeGreaterThan(64 * 1024)
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(2)
    expect(page.totalLines).toBe(2)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()

    const partial = readLines(body, ['1-1'], READ_CAPABILITIES['global.read'])
    expect(partial.lastLine).toBe(1)
    expect(partial.nextSelector).toEqual(['2-2'])
  })

  it('keeps raw original content under the same folding, without a page clip', () => {
    const body = `${'y'.repeat(70_000)}\r\nsecond line\r\n`
    const page = readLines(body, ['raw'], READ_CAPABILITIES['global.read'])
    expect(page.text.startsWith('y'.repeat(240))).toBe(true)
    expect(page.text).toContain('\n↳')
    expect(page.text.endsWith('second line')).toBe(true)
    expect(page.text).not.toContain('1:')
    expect(Buffer.byteLength(page.text, 'utf8')).toBeGreaterThan(64 * 1024)
    expect(page.lastLine).toBe(2)
    expect(page.totalLines).toBe(2)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()
  })

  it('projects a core rejection with the native wire data', () => {
    const malformed = failureOf(() => assertSelector(READ_CAPABILITIES['node.list'], ['0']))
    expect(malformed.code).toBe('bad_frame')
    expect(malformed.data).toMatchObject({
      reason: 'invalid_selector',
      field: 'selector',
      token: '0',
      action: 'node.list',
    })
  })

  it('rejects any selector on a non-reading action', () => {
    expect(() => assertNoSelector('job.kill', ['1-2'])).toThrowError(/does not accept selector/)
    expect(() => assertNoSelector('job.kill', undefined)).not.toThrow()
  })

  it('renders a line page with numbering, raw and a continuation', () => {
    const numbered = readLines('a\nb\nc\n', ['2-3'], READ_CAPABILITIES['global.read'])
    expect(numbered.text).toBe('2:b\n3:c')
    expect(numbered.firstLine).toBe(2)
    expect(numbered.lastLine).toBe(3)
    expect(numbered.totalLines).toBe(3)
    expect(numbered.nextSelector).toBeUndefined()

    const raw = readLines('a\nb\n', ['raw'], READ_CAPABILITIES['global.read'])
    expect(raw.text).toBe('a\nb')

    const folded = readLines('a\n↳b\n', ['raw'], READ_CAPABILITIES['global.read'])
    expect(folded.text).toBe('a\n↳b')

    const cut = readLines('aaaa\nbbbb\n', ['1-1'], READ_CAPABILITIES['global.read'])
    expect(cut.text).toBe('1:aaaa')
    expect(cut.truncated).toBe(true)
    expect(cut.nextSelector).toEqual(['2-2'])
  })

  it('keeps one long logical line folded into the same numbering', () => {
    const page = readLines(`${'x'.repeat(250)}\n`, ['1', 'raw'], READ_CAPABILITIES['global.read'])
    expect(page.text).toBe(`${'x'.repeat(240)}\n↳${'x'.repeat(10)}`)
    expect(page.totalLines).toBe(1)
    expect(page.lastLine).toBe(1)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()
  })

  it('matches the native projection for empty text', () => {
    const page = readLines('', undefined, READ_CAPABILITIES['global.read'])
    expect(page.text).toBe('')
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(0)
    expect(page.totalLines).toBe(0)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()
  })

  it('covers first, middle, union, tail, open, count, empty and out-of-range for every action', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const lines = 'one\ntwo\nthree\nfour\nfive\n'
      const selected = (tokens: string[]) => readLines(lines, tokens, capability).text

      expect(selected(['1-2']), `${capability.action} first`).toBe('1:one\n2:two')
      expect(selected(['3-4']), `${capability.action} middle`).toBe('3:three\n4:four')
      expect(selected(['1-1', '4-5']), `${capability.action} union`).toBe('1:one\n4:four\n5:five')
      expect(selected(['-2']), `${capability.action} tail`).toBe('4:four\n5:five')
      expect(selected(['3-']), `${capability.action} open`).toBe('3:three\n4:four\n5:five')
      expect(selected(['2+2']), `${capability.action} count`).toBe('2:two\n3:three')
      expect(selected(['9-10']), `${capability.action} empty`).toBe('')
      expect(selected(['10-20']), `${capability.action} beyond`).toBe('')
    }
  })

  it('applies the shared default window and continuation to every action', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const total = DEFAULT_WINDOW + 1
      const page = readLines(bodyOf(total), undefined, capability)
      expect(page.firstLine, capability.action).toBe(1)
      expect(page.lastLine, capability.action).toBe(DEFAULT_WINDOW)
      expect(page.truncated, capability.action).toBe(true)
      expect(page.nextSelector, capability.action).toEqual([
        `folded:${DEFAULT_WINDOW + 1}-${DEFAULT_WINDOW + 1}`,
      ])
    }
  })

  it('accepts raw on every reading action', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      expect(readLines('a\n', ['raw'], capability).text, capability.action).toBe('a')
    }
  })

  it('names every reading action once, and the action is the whole declaration', () => {
    expect(Object.keys(READ_CAPABILITIES).toSorted()).toEqual([
      'glob',
      'global.list',
      'global.read',
      'grep.content',
      'grep.count',
      'job.list',
      'lsp.capabilities',
      'lsp.code_actions',
      'lsp.definition',
      'lsp.diagnostics',
      'lsp.hover',
      'lsp.implementation',
      'lsp.list',
      'lsp.references',
      'lsp.status',
      'lsp.symbols',
      'lsp.type_definition',
      'mcp.list',
      'mcp.resource.text',
      'mcp.resources',
      'mcp.tool_describe',
      'memory.recall',
      'node.info',
      'node.list',
      'read.directory',
      'read.text',
      'result.list',
      'result.read',
      'workspace.list',
      'workspace.status',
    ])
    for (const [name, capability] of Object.entries(READ_CAPABILITIES)) {
      expect(capability, name).toEqual({ action: name })
    }
  })
})
