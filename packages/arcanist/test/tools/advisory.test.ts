import { describe, expect, it } from 'vitest'
import { PARTIAL_SELECTOR, Partial } from '#arcanist/tools/advisory'

describe('the partial advisory', () => {
  it('sends the caller to the first page of the stored result', () => {
    const advice = new Partial({ node: 'dev', id: '3-1k' })

    expect(advice.kind).toBe('partial')
    // Continuation advice sits with the other read-on suggestions, not with the
    // notes that repair an argument.
    expect(advice.order).toBe(1)
    expect(advice.render()).toBe(
      'Output incomplete; read result { node: "dev", id: "3-1k", selector: ["1-200"] }.',
    )
    expect(advice.fields()).toEqual({
      next: {
        tool: 'result',
        args: { node: 'dev', id: '3-1k', selector: ['1-200'] },
      },
    })
  })

  it('keeps a page the caller chose, and never shares the default one', () => {
    const advice = new Partial({ node: 'dev', id: '3-1k', selector: ['40-80'] })

    expect(advice.render()).toContain('selector: ["40-80"]')
    expect(advice.fields()).toEqual({
      next: { tool: 'result', args: { node: 'dev', id: '3-1k', selector: ['40-80'] } },
    })
    // The default is one shared value; a caller must not be able to edit the
    // page every other partial result is read from.
    expect(Object.isFrozen(PARTIAL_SELECTOR)).toBe(true)
  })
})
