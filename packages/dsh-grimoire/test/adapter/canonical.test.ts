import { project } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { toCanonical } from '#dsh-grimoire/adapter/result'

import type { Advisory } from 'arcanist'

function advisory(kind: string, order: number): Advisory {
  return {
    kind,
    order,
    render: () => `${kind} text`,
    fields: () => ({ kind }),
  }
}

/**
 * The canonical value is what dsh validates and hands to the model, so the two
 * things worth pinning here are that it is built from a projected outcome (one
 * content list, one body) and that suggestions leave as data in a stable order
 * rather than as sentences the host would have to re-read.
 */
describe('toCanonical', () => {
  it('projects a produced result into one content list', () => {
    const canonical = toCanonical(project({ value: { ok: true }, text: 'body' }))

    expect(canonical.value).toEqual({ ok: true })
    expect(canonical.content).toEqual([{ type: 'text', text: 'body' }])
    expect(canonical.advisories).toEqual([])
    expect(canonical.isError).toBe(false)
  })

  it('keeps an attachment part untouched', () => {
    const attachment = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 4 }
    const canonical = toCanonical(
      project({ value: {}, text: 'envelope', parts: [{ type: 'attachment', attachment }] }),
    )

    const part = canonical.content[1]
    expect(part?.type).toBe('attachment')
    expect(part?.type === 'attachment' && part.attachment).toBe(attachment)
  })

  it('ships suggestions as ordered data', () => {
    const outcome = { ...project({ value: {}, text: 'x' }), advisories: [] }
    const withAdvice = {
      ...outcome,
      advisories: [advisory('stopped', 1), advisory('more', 0)],
    }

    expect(toCanonical(withAdvice).content).toEqual([
      { type: 'text', text: 'x' },
      { type: 'text', text: 'more text' },
      { type: 'text', text: 'stopped text' },
    ])
    expect(toCanonical(withAdvice).advisories).toEqual([
      { kind: 'more', fields: { kind: 'more' } },
      { kind: 'stopped', fields: { kind: 'stopped' } },
    ])
  })
})
