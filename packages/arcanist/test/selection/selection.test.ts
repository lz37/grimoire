import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'
import { readLines } from '#arcanist/selection/lines'
import {
  assertNoSelector,
  assertSelector,
  selectorProperty,
  selectorPropertyForActions,
} from '#arcanist/selection/schema'
import { normalize, parseSelector } from '#arcanist/selection/select'

describe('selector grammar', () => {
  it('matches the shared Rust/TS fixture', () => {
    const cases = JSON.parse(
      readFileSync(new URL('../../../../conformance/selector-cases.json', import.meta.url), 'utf8'),
    ) as readonly {
      readonly name: string
      readonly tokens: readonly string[]
      readonly total: number
      readonly spans: readonly (readonly [number, number])[]
    }[]
    for (const entry of cases) {
      const spans = normalize(
        parseSelector(entry.tokens, READ_CAPABILITIES['read.text']),
        entry.total,
      ).map((span) => [span.start, span.end])
      expect(spans, entry.name).toEqual(entry.spans)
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

  it('keeps later real lines addressable after clipping the first line', () => {
    const page = readLines(
      `${'x'.repeat(70_000)}\ny\n`,
      ['1-2'],
      READ_CAPABILITIES['global.read'],
      64 * 1024,
    )
    expect(page.text).toHaveLength(64 * 1024)
    expect(page.lastLine).toBe(1)
    expect(page.truncated).toBe(true)
    expect(page.nextSelector).toEqual(['2-2'])
  })

  it('rejects raw where an action has no numbering to suppress', () => {
    expect(() => readItems(['a'], ['raw'], READ_CAPABILITIES['node.list'])).toThrowError(
      /raw is not supported/,
    )
    expect(() => assertSelector(READ_CAPABILITIES['node.list'], ['raw'])).toThrowError(
      /raw is not supported/,
    )
  })

  it('rejects any selector on a non-reading action', () => {
    expect(() => assertNoSelector('job.kill', ['1-2'])).toThrowError(/does not accept selector/)
    expect(() => assertNoSelector('job.kill', undefined)).not.toThrow()
  })

  it('renders a line page with numbering, raw and a continuation', () => {
    const numbered = readLines('a\nb\nc\n', ['2-3'], READ_CAPABILITIES['global.read'])
    expect(numbered.text).toBe('2:b\n3:c')
    expect(numbered.firstLine).toBe(1)
    expect(numbered.lastLine).toBe(3)
    expect(numbered.totalLines).toBe(3)
    expect(numbered.nextSelector).toBeUndefined()

    const raw = readLines('a\nb\n', ['raw'], READ_CAPABILITIES['global.read'])
    expect(raw.text).toBe('a\nb')

    const folded = readLines('a\n↳b\n', ['raw'], READ_CAPABILITIES['global.read'])
    expect(folded.text).toBe('a\n↳b')

    const cut = readLines('aaaa\nbbbb\n', ['1-2'], READ_CAPABILITIES['global.read'], 10)
    expect(cut.text).toBe('1:aaaa')
    expect(cut.truncated).toBe(true)
    expect(cut.nextSelector).toEqual(['2-2'])
  })

  it('covers first, middle, union, tail, open, count, empty and out-of-range for every action', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const lines = 'one\ntwo\nthree\nfour\nfive\n'
      const items = ['a', 'b', 'c', 'd', 'e']
      const read = (tokens: string[]) =>
        capability.unit === 'real-line'
          ? readLines(lines, tokens, capability)
          : readItems(items, tokens, capability)
      const selected = (tokens: string[]) => {
        const page = read(tokens)
        return capability.unit === 'real-line'
          ? (page as ReturnType<typeof readLines>).text
          : (page as ReturnType<typeof readItems>).items.join('')
      }

      expect(selected(['1-2']), `${capability.action} first`).toBe(
        capability.unit === 'real-line' ? '1:one\n2:two' : 'ab',
      )
      expect(selected(['3-4']), `${capability.action} middle`).toBe(
        capability.unit === 'real-line' ? '3:three\n4:four' : 'cd',
      )
      expect(selected(['1-1', '4-5']), `${capability.action} union`).toBe(
        capability.unit === 'real-line' ? '1:one\n4:four\n5:five' : 'ade',
      )
      expect(selected(['-2']), `${capability.action} tail`).toBe(
        capability.unit === 'real-line' ? '4:four\n5:five' : 'de',
      )
      expect(selected(['3-']), `${capability.action} open`).toBe(
        capability.unit === 'real-line' ? '3:three\n4:four\n5:five' : 'cde',
      )
      expect(selected(['2+2']), `${capability.action} count`).toBe(
        capability.unit === 'real-line' ? '2:two\n3:three' : 'bc',
      )
      expect(selected(['9-10']), `${capability.action} empty`).toBe('')
      expect(selected(['10-20']), `${capability.action} beyond`).toBe('')
    }
  })

  it('applies every action default window and continuation', () => {
    for (const capability of Object.values(READ_CAPABILITIES)) {
      const [start, end] = capability.defaultRange.split('-').map(Number)
      const total = end + 1
      if (capability.unit === 'real-line') {
        const text = `${Array.from({ length: total }, (_, index) => String(index + 1)).join('\n')}\n`
        const page = readLines(text, undefined, capability)
        expect(page.firstLine, capability.action).toBe(start)
        expect(page.lastLine, capability.action).toBe(end)
        expect(page.truncated, capability.action).toBe(true)
        expect(page.nextSelector, capability.action).toEqual([`${end + 1}-${end + 1}`])
      } else {
        const items = Array.from({ length: total }, (_, index) => String(index + 1))
        const page = readItems(items, undefined, capability)
        expect(page.items, capability.action).toHaveLength(end)
        expect(page.total, capability.action).toBe(total)
        expect(page.truncated, capability.action).toBe(true)
        expect(page.nextSelector, capability.action).toEqual([`${end + 1}-${end + 1}`])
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
        capability.unit === 'real-line'
          ? readLines('a\n', ['raw'], capability).text
          : readItems(['a'], ['raw'], capability).items.join('')
      if (capability.raw) expect(readRaw()).toBe('a')
      else expect(readRaw).toThrowError(/raw is not supported/)
    }
  })

  it('describes every action from the same capability table', () => {
    expect(Object.keys(READ_CAPABILITIES).toSorted()).toEqual([
      'glob',
      'global.list',
      'global.read',
      'grep.content',
      'grep.count',
      'job.list',
      'lsp.definition',
      'lsp.diagnostics',
      'lsp.hover',
      'lsp.list',
      'lsp.references',
      'mcp.list',
      'mcp.resource.text',
      'mcp.resources',
      'node.list',
      'read.directory',
      'read.text',
      'result.list',
      'result.read',
      'workspace.list',
    ])
    const property = selectorPropertyForActions([
      READ_CAPABILITIES['read.text'],
      READ_CAPABILITIES['node.list'],
    ])
    expect(property.type).toBe('array')
    expect(property.description).toContain('read.text: real lines, raw supported')
    expect(property.description).toContain('node.list: items, raw unsupported')
    expect(selectorProperty(READ_CAPABILITIES['mcp.list']).description).toContain(
      '"raw" is rejected',
    )
  })
})
