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

describe('selector grammar', () => {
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

    const cut = readLines('aaaa\nbbbb\n', ['1-2'], READ_CAPABILITIES['global.read'], 10)
    expect(cut.text).toBe('1:aaaa')
    expect(cut.truncated).toBe(true)
    expect(cut.nextSelector).toEqual(['2-2'])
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
