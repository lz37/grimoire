import { imageProduced, project, textProduced } from 'arcanist'
import { describe, expect, it } from 'vitest'

/**
 * `project` is the one place a `Produced` becomes a `ToolOutcome`, so the
 * properties worth pinning are the ones a caller could notice if it were not:
 * the value is the same reference, the body keeps its bytes, an attachment part
 * is the same part, and the suggestion list starts empty rather than inventing
 * an entry.
 */
describe('project', () => {
  it('keeps the value reference and the body bytes', () => {
    const value = { path: 'src/a.ts', version: 'v1' }
    const produced = textProduced(value, '1: hello\n2: world')

    const outcome = project(produced)

    expect(outcome.value).toBe(value)
    expect(outcome.content).toEqual([{ type: 'text', text: '1: hello\n2: world' }])
    expect(outcome.advisories).toEqual([])
    expect(outcome.isError).toBeUndefined()
  })

  it('carries the attachment reference rather than a copy of it', () => {
    const attachment = {
      attachmentId: 'att_1',
      mediaType: 'image/png',
      bytes: 68,
      width: 4,
      height: 3,
    }
    const produced = imageProduced({ path: '/roots/dev/pic.png', image: attachment })

    const outcome = project(produced)

    expect(outcome.content).toHaveLength(2)
    expect(outcome.content[0]).toMatchObject({ type: 'text' })
    const part = outcome.content[1]
    expect(part?.type).toBe('attachment')
    expect(part?.type === 'attachment' && part.attachment).toBe(attachment)
    expect(outcome.advisories).toEqual([])
  })

  it('passes a body-less result through as its parts alone', () => {
    const parts = [{ type: 'text' as const, text: '[context push] rules' }]
    const outcome = project({ value: {}, parts })

    expect(outcome.content).toEqual(parts)
    expect(outcome.advisories).toEqual([])
  })

  it('keeps an error flag and never adds one', () => {
    expect(project({ value: {}, text: 'x', isError: true }).isError).toBe(true)
    expect(project({ value: {}, text: 'x' }).isError).toBeUndefined()
  })
})
