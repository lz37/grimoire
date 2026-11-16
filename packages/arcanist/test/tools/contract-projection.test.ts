import { describe, expect, it } from 'vitest'

import { project } from '#arcanist/tools/project'

import type { Advisory } from '#arcanist/tools/advisory'

function note(kind: string, order: number): Advisory {
  return {
    kind,
    order,
    render: () => `${kind} text`,
    fields: () => ({ kind }),
  }
}

/**
 * The old projection path is what every pre-catalog tool still runs, so the
 * properties worth pinning are the ones a later contract slice could silently
 * change: the value reference, the body bytes, the part order, and an advisory
 * list that is empty only when the call produced none.
 */
describe('legacy projection', () => {
  it('keeps the value reference and the body bytes with no advice', () => {
    const value = { path: 'src/a.ts', version: 'v1' }
    const outcome = project({ value, text: '1: hello\n2: world' })

    expect(outcome.value).toBe(value)
    expect(outcome.content).toEqual([{ type: 'text', text: '1: hello\n2: world' }])
    expect(outcome.advisories).toEqual([])
    expect(outcome.isError).toBeUndefined()
  })

  it('orders the body, then the parts, then the produced advice', () => {
    const parts = [{ type: 'text' as const, text: 'tail' }]
    const advisories = [note('lsp-config', 20), note('retry', 10)]
    const outcome = project({ value: {}, text: 'body', parts, advisories })

    expect(outcome.content).toEqual([
      { type: 'text', text: 'body' },
      { type: 'text', text: 'tail' },
    ])
    expect(outcome.advisories.map((advisory) => advisory.kind)).toEqual(['lsp-config', 'retry'])
    expect(outcome.advisories[0]).toBe(advisories[0])
  })

  it('keeps the attachment part and the error flag untouched', () => {
    const attachment = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 4 }
    const outcome = project({
      value: {},
      parts: [{ type: 'attachment', attachment }],
      isError: true,
    })

    const part = outcome.content[0]
    expect(part?.type).toBe('attachment')
    expect(part?.type === 'attachment' && part.attachment).toBe(attachment)
    expect(outcome.isError).toBe(true)
    expect(outcome.advisories).toEqual([])
  })
})
