/**
 * The adapter must run exactly one projection per executed result.
 *
 * This is the only test that observes the real `toDshTool` path rather than
 * calling `project` itself, so it is what makes "one projector" a property of the
 * adapter instead of a convention the tests happen to share.
 */
import type * as Arcanist from 'arcanist'
import { vi } from 'vitest'

const projectSpy = vi.hoisted(() => vi.fn())

vi.mock('arcanist', async (importOriginal) => {
  const actual = await importOriginal<typeof Arcanist>()
  projectSpy.mockImplementation(actual.project)
  return { ...actual, project: projectSpy }
})

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ContextFor } from '#src/adapter/tool'
import { beforeEach, describe, expect, it } from 'vitest'
import { toDshTool } from '#src/adapter/tool'

/** A context the probe tools never read: they answer from the spec itself. */
const contextFor = (() => ({})) as unknown as ContextFor

const exec = { signal: new AbortController().signal } as unknown as ToolRunContext

function probe(produced: object) {
  return {
    name: 'probe',
    description: 'probe',
    parameters: { type: 'object' as const, properties: {} },
    execute: async () => produced,
  }
}

beforeEach(() => {
  projectSpy.mockClear()
})

describe('toDshTool', () => {
  it('projects each result exactly once', async () => {
    const tool = toDshTool(probe({ value: { ok: true }, text: 'body' }), contextFor, () => {})

    const outcome = await tool.execute({}, exec)

    expect(projectSpy).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ value: { ok: true }, isError: false })
    expect(outcome?.content).toEqual([{ type: 'text', text: 'body' }])
  })

  it('keeps an attachment part through the single projection', async () => {
    const attachment = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 4 }
    const tool = toDshTool(
      probe({ value: {}, text: 'envelope', parts: [{ type: 'attachment', attachment }] }),
      contextFor,
      () => {},
    )

    const outcome = await tool.execute({}, exec)

    expect(projectSpy).toHaveBeenCalledTimes(1)
    expect(outcome?.content).toHaveLength(2)
    const part = outcome?.content?.[1]
    expect(part?.type === 'attachment' && part.attachment).toBe(attachment)
  })
})
