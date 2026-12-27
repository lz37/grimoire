import { project } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { renderOutcome, toCanonical } from '#dsh-grimoire/adapter/result'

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
      { type: 'text', text: '\n\nmore text' },
      { type: 'text', text: '\n\nstopped text' },
    ])
    expect(toCanonical(withAdvice).advisories).toEqual([
      { kind: 'more', fields: { kind: 'more' } },
      { kind: 'stopped', fields: { kind: 'stopped' } },
    ])
  })

  it('separates every advisory block from a nonempty body and from each other', () => {
    const outcome = {
      ...project({ value: {}, text: 'body' }),
      advisories: [advisory('first', 1), advisory('second', 2)],
    }

    const canonical = toCanonical(outcome)
    expect(renderOutcome(canonical)).toEqual([
      { type: 'text', text: 'body\n\nfirst text\n\nsecond text' },
    ])
    expect(canonical.content).toEqual([
      { type: 'text', text: 'body' },
      { type: 'text', text: '\n\nfirst text' },
      { type: 'text', text: '\n\nsecond text' },
    ])
  })

  it('does not open with a blank line when there is no body', () => {
    const outcome = {
      ...project({ value: {} }),
      advisories: [advisory('only', 1)],
    }

    expect(toCanonical(outcome).content).toEqual([{ type: 'text', text: 'only text' }])
  })

  it('does not add a leading blank line to an empty body', () => {
    const outcome = {
      ...project({ value: {}, text: '' }),
      advisories: [advisory('only', 1)],
    }

    expect(toCanonical(outcome).content).toEqual([
      { type: 'text', text: '' },
      { type: 'text', text: 'only text' },
    ])
  })

  it('keeps the attachment reference and order before a separated advisory', () => {
    const attachment = { attachmentId: 'att_2', mediaType: 'image/png', bytes: 8 }
    const outcome = {
      ...project({
        value: {},
        text: 'envelope',
        parts: [{ type: 'attachment', attachment }],
      }),
      advisories: [advisory('after', 1)],
    }

    const canonical = toCanonical(outcome)
    const part = canonical.content[1]
    expect(canonical.content).toHaveLength(3)
    expect(part).toEqual({ type: 'attachment', attachment })
    expect(part?.type === 'attachment' && part.attachment).toBe(attachment)
    expect(canonical.content[2]).toEqual({ type: 'text', text: '\n\nafter text' })
    expect(renderOutcome(canonical)).toEqual([
      { type: 'text', text: 'envelope' },
      { type: 'image', attachment },
      { type: 'text', text: '\n\nafter text' },
    ])
    expect(canonical.value).toBe(outcome.value)
  })
})
