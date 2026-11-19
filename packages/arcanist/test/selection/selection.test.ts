import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { selectItems } from '#arcanist/selection/core'
import { readItems } from '#arcanist/selection/items'
import { readLines } from '#arcanist/selection/lines'
import {
  assertNoSelector,
  assertSelector,
  selectorProperty,
  selectorPropertyForActions,
} from '#arcanist/selection/schema'

import cases from '../../../../conformance/selector-cases.json' with { type: 'json' }

import type { ItemPage } from '#arcanist/selection/items'
import type { LinePage } from '#arcanist/selection/lines'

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

describe('selector grammar', () => {
  it('matches the shared core corpus through the host adapter', () => {
    for (const entry of cases) {
      const page = selectItems(entry.total, entry.tokens, READ_CAPABILITIES['read.text'])
      expect(
        page.spans.map(([start, end]) => [start, end]),
        entry.name,
      ).toEqual(entry.spans)
      expect(page.total, entry.name).toBe(entry.total)
    }
  })

  it('selects closed, open, tail, count and single ranges', () => {
    const items = ['a', 'b', 'c', 'd', 'e']
    const capability = READ_CAPABILITIES['node.list']
    const selected = (selector: string[]) => readItems(items, selector, capability).items.join('')

    expect(selected(['2-4'])).toBe('bcd')
    expect(selected(['3-'])).toBe('cde')
    expect(selected(['-2'])).toBe('de')
    expect(selected(['2+2'])).toBe('bc')
    expect(selected(['4'])).toBe('d')
  })

  it('merges overlapping ranges and preserves source order', () => {
    const items = ['a', 'b', 'c', 'd']
    const page = readItems(items, ['4-4', '1-2', '2-3'], READ_CAPABILITIES['node.list'])
    expect(page.items).toEqual(['a', 'b', 'c', 'd'])
    expect(page.total).toBe(4)
    expect(page.truncated).toBe(false)
  })

  it('keeps a tail and an open range relative to the source total', () => {
    const items = Array.from({ length: 10 }, (_, index) => String(index + 1))
    const page = readItems(items, ['-3', '2+2'], READ_CAPABILITIES['node.list'])
    expect(page.items).toEqual(['2', '3', '8', '9', '10'])
  })

  it('accepts leading zeroes like the node grammar', () => {
    const page = readItems(['a', 'b', 'c'], ['02-03'], READ_CAPABILITIES['node.list'])
    expect(page.items).toEqual(['b', 'c'])
  })

  it('continues after an implicit default window', () => {
    const items = Array.from({ length: 301 }, (_, index) => String(index + 1))
    const page = readItems(items, undefined, READ_CAPABILITIES['node.list'])
    expect(page.items).toHaveLength(300)
    expect(page.truncated).toBe(true)
    expect(page.nextSelector).toEqual(['301-301'])
  })

  it('continues after the default line window', () => {
    const text = `${Array.from({ length: 301 }, (_, index) => String(index + 1)).join('\n')}\n`
    const page = readLines(text, undefined, READ_CAPABILITIES['global.read'])
    expect(page.lastLine).toBe(300)
    expect(page.truncated).toBe(true)
    expect(page.nextSelector).toEqual(['301-301'])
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

  it('pages node_info in folded coordinates beyond the old 300-line window', () => {
    const text = `${Array.from({ length: 301 }, (_, index) => `line ${index + 1}`).join('\n')}\n`
    const page = readLines(text, undefined, READ_CAPABILITIES['node.info'])
    expect(page.firstLine).toBe(1)
    expect(page.lastLine).toBe(301)
    expect(page.totalLines).toBe(301)
    expect(page.truncated).toBe(false)
    expect(page.nextSelector).toBeUndefined()
    expect(page.text.endsWith('301:line 301')).toBe(true)
  })

  it('defaults a logical action to folded:1-2000 and continues in folded', () => {
    const text = `${Array.from({ length: 2001 }, (_, index) => String(index + 1)).join('\n')}\n`
    const page = readLines(text, undefined, READ_CAPABILITIES['mcp.tool_describe'])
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

  it('keeps folded ranges outside real-line and item capabilities', () => {
    // Only the surfaces that still count their own units refuse the folded
    // coordinate: an item list has no folded lines and a real-line document
    // counts its own lines.
    for (const capability of [
      READ_CAPABILITIES['global.list'],
      READ_CAPABILITIES['node.list'],
      READ_CAPABILITIES['workspace.list'],
      READ_CAPABILITIES['global.read'],
    ]) {
      const error = failureOf(() => assertSelector(capability, ['folded:1-2']))
      expect(error.code, capability.action).toBe('bad_frame')
      expect(error.data, capability.action).toMatchObject({
        reason: 'invalid_selector',
        field: 'selector',
        token: 'folded:1-2',
        action: capability.action,
      })
    }
  })

  it('accepts folded ranges on the migrated logical profiles', () => {
    // A logical document owns both coordinates, so the folded range is part of
    // its grammar rather than an error.
    for (const capability of [
      READ_CAPABILITIES['read.directory'],
      READ_CAPABILITIES['result.read'],
      READ_CAPABILITIES['result.list'],
      READ_CAPABILITIES['workspace.status'],
      READ_CAPABILITIES['mcp.list'],
      READ_CAPABILITIES['mcp.resources'],
      READ_CAPABILITIES['mcp.resource.text'],
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.type_definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.symbols'],
      READ_CAPABILITIES['glob'],
      READ_CAPABILITIES['grep.content'],
      READ_CAPABILITIES['grep.count'],
    ]) {
      expect(() => assertSelector(capability, ['folded:1-2']), capability.action).not.toThrow()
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
    const raw = failureOf(() => readItems(['a'], ['raw'], READ_CAPABILITIES['node.list']))
    expect(raw).toBeInstanceOf(CoreError)
    expect(raw.code).toBe('bad_frame')
    expect(raw.data).toMatchObject({
      reason: 'selector_unsupported',
      field: 'selector',
      kind: 'raw',
      action: 'node.list',
      accepted: ['range'],
    })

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

  it('keeps one long real line folded into the same numbering', () => {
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
      const items = ['a', 'b', 'c', 'd', 'e']
      const asLines = capability.unit !== 'item'
      const read = (tokens: string[]) =>
        asLines ? readLines(lines, tokens, capability) : readItems(items, tokens, capability)
      const selected = (tokens: string[]) => {
        const page = read(tokens)
        return asLines ? (page as LinePage).text : (page as ItemPage<string>).items.join('')
      }

      expect(selected(['1-2']), `${capability.action} first`).toBe(asLines ? '1:one\n2:two' : 'ab')
      expect(selected(['3-4']), `${capability.action} middle`).toBe(
        asLines ? '3:three\n4:four' : 'cd',
      )
      expect(selected(['1-1', '4-5']), `${capability.action} union`).toBe(
        asLines ? '1:one\n4:four\n5:five' : 'ade',
      )
      expect(selected(['-2']), `${capability.action} tail`).toBe(asLines ? '4:four\n5:five' : 'de')
      expect(selected(['3-']), `${capability.action} open`).toBe(
        asLines ? '3:three\n4:four\n5:five' : 'cde',
      )
      expect(selected(['2+2']), `${capability.action} count`).toBe(
        asLines ? '2:two\n3:three' : 'bc',
      )
      expect(selected(['9-10']), `${capability.action} empty`).toBe('')
      expect(selected(['10-20']), `${capability.action} beyond`).toBe('')
    }
  })

  it('applies every action default window and continuation', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const end = capability.defaultItems
      const total = end + 1
      // A logical action counts folded lines, and its continuation keeps the
      // `folded:` prefix so the next call stays in the same coordinate.
      const prefix = capability.unit === 'logical' ? 'folded:' : ''
      const next = [`${prefix}${end + 1}-${end + 1}`]
      if (capability.unit !== 'item') {
        const text = `${Array.from({ length: total }, (_, index) => String(index + 1)).join('\n')}\n`
        const page = readLines(text, undefined, capability)
        expect(page.firstLine, capability.action).toBe(1)
        expect(page.lastLine, capability.action).toBe(end)
        expect(page.truncated, capability.action).toBe(true)
        expect(page.nextSelector, capability.action).toEqual(next)
      } else {
        const items = Array.from({ length: total }, (_, index) => String(index + 1))
        const page = readItems(items, undefined, capability)
        expect(page.items, capability.action).toHaveLength(end)
        expect(page.total, capability.action).toBe(total)
        expect(page.truncated, capability.action).toBe(true)
        expect(page.nextSelector, capability.action).toEqual(next)
      }
    }
  })

  it('declares and enforces raw for every reading action', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const property = selectorProperty(capability)
      expect(property.description).toContain(`${capability.action}:`)
      expect(property.description).toContain(
        capability.raw ? '"raw" suppresses numbering' : '"raw" is rejected',
      )
      const readRaw = () =>
        capability.unit !== 'item'
          ? readLines('a\n', ['raw'], capability).text
          : readItems(['a'], ['raw'], capability).items.join('')
      if (capability.raw) {
        expect(readRaw(), capability.action).toBe('a')
      } else {
        const error = failureOf(readRaw)
        expect(error.code, capability.action).toBe('bad_frame')
        expect(error.data, capability.action).toMatchObject({ kind: 'raw' })
      }
    }
  })

  it('rejects raw before the source is asked', () => {
    expect(() => assertSelector(READ_CAPABILITIES['node.list'], ['raw'])).toThrowError(CoreError)
  })

  it('describes every action from the same capability table', () => {
    expect(Object.keys(READ_CAPABILITIES).toSorted()).toEqual([
      'glob',
      'global.list',
      'global.read',
      'grep.content',
      'grep.count',
      'job.list',
      'lsp.code_actions',
      'lsp.definition',
      'lsp.diagnostics',
      'lsp.hover',
      'lsp.implementation',
      'lsp.list',
      'lsp.references',
      'lsp.symbols',
      'lsp.type_definition',
      'mcp.list',
      'mcp.resource.text',
      'mcp.resources',
      'mcp.tool_describe',
      'node.info',
      'node.list',
      'read.directory',
      'read.text',
      'result.list',
      'result.read',
      'workspace.list',
      'workspace.status',
    ])
    const property = selectorPropertyForActions([
      READ_CAPABILITIES['read.text'],
      READ_CAPABILITIES['node.list'],
    ])
    expect(property.type).toBe('array')
    expect(property.description).toContain(
      'read.text: logical lines and folded ranges ("folded:1-2000"), raw supported',
    )
    expect(property.description).toContain('node.list: items, raw unsupported')
    expect(selectorProperty(READ_CAPABILITIES['mcp.list']).description).toContain('logical lines')
  })
})
