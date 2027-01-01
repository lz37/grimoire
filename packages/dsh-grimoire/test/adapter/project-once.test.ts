import { vi } from 'vitest'

import type * as Arcanist from 'arcanist'
import type { Produced } from 'arcanist'

const projectSpy = vi.hoisted(() => vi.fn())

vi.mock('arcanist', async (importOriginal) => {
  const actual = await importOriginal<typeof Arcanist>()
  projectSpy.mockImplementation(actual.project)
  return { ...actual, project: projectSpy }
})

import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import { beforeEach, describe, expect, it } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'

import { makeContext } from '../../../arcanist/test/support/context.js'
import { toolExecution } from '../support/plugin.js'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'

/** A context the probe tools never read: they answer from the spec itself. */
const contextFor: ContextFor = (call) => makeContext(call)

async function executeProbe(tool: ToolDefinition): Promise<Record<string, unknown>> {
  const outcome = await tool.execute({}, toolExecution())
  if (!hasPlainPrototype(outcome) || Array.isArray(outcome)) {
    throw new Error('expected a canonical result object')
  }
  return outcome
}

function probe(produced: Produced) {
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

/**
 * The adapter must run exactly one projection per executed result.
 *
 * This is the only test that observes the real `toDshTool` path rather than
 * calling `project` itself, so it is what makes "one projector" a property of the
 * adapter instead of a convention the tests happen to share.
 */
describe('toDshTool', () => {
  it('projects each result exactly once', async () => {
    const tool = toDshTool(probe({ value: { ok: true }, text: 'body' }), contextFor, () => {})

    const outcome = await executeProbe(tool)

    expect(projectSpy).toHaveBeenCalledTimes(1)
    expect(outcome.value).toEqual({ ok: true })
    expect(outcome.isError).toBe(false)
    expect(outcome.content).toEqual([{ type: 'text', text: 'body' }])
  })

  it('keeps an attachment part through the single projection', async () => {
    const attachment = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 4 }
    const tool = toDshTool(
      probe({ value: {}, text: 'envelope', parts: [{ type: 'attachment', attachment }] }),
      contextFor,
      () => {},
    )

    const outcome = await executeProbe(tool)

    expect(projectSpy).toHaveBeenCalledTimes(1)
    expect(outcome.content).toHaveLength(2)
    if (!Array.isArray(outcome.content)) throw new Error('expected canonical content parts')
    const part: unknown = outcome.content[1]
    if (!hasPlainPrototype(part) || Array.isArray(part)) {
      throw new Error('expected an attachment part object')
    }
    expect(part.type).toBe('attachment')
    expect(part.attachment).toBe(attachment)
  })
})
