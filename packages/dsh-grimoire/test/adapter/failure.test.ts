import { HarnessError } from '@deepseek-ai/dsh-llm'
import { CoreError } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolContext, ToolSpec } from 'arcanist'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'

const exec = {
  signal: new AbortController().signal,
  agent: { id: 'agent-1' },
} as unknown as ToolRunContext

/** A tool whose call always fails with the value under test. */
function failing(error: unknown): ToolSpec {
  return {
    name: 'shell',
    description: 'fails on purpose',
    parameters: { type: 'object', properties: {} },
    async execute() {
      throw error
    },
  }
}

/** A context whose anchor names one node, as a shell call's does. */
function context(node: string | undefined): ToolContext {
  return {
    agentId: 'agent-1',
    signal: exec.signal,
    log: () => {},
    anchor: node === undefined ? {} : { node },
  } as unknown as ToolContext
}

/** Run one failing call through the real adapter and return what it threw. */
async function failureOf(
  thrown: unknown,
  options: { readonly anchor?: string; readonly args?: Record<string, string> } = {},
): Promise<unknown> {
  const contextFor: ContextFor = () => context(options.anchor)
  const tool = toDshTool(failing(thrown), contextFor, () => {})
  return tool.execute(options.args ?? {}, exec).catch((error: unknown) => error)
}

/** The dsh failure this crossing is expected to produce. */
function asFailure(error: unknown): HarnessError {
  if (!(error instanceof HarnessError)) throw new Error(`not a HarnessError: ${String(error)}`)
  return error
}

/**
 * A core failure crossing into dsh: what it keeps.
 *
 * The adapter is the one place a thrown core failure becomes the `HarnessError`
 * dsh routes on, so these cases run the real `toDshTool` boundary and assert what
 * a model and the registry actually see: the wire code, the message, the advice
 * line a registered family adds, and the structured half the message has no room
 * for.
 */
describe('a core failure crossing into dsh', () => {
  it('keeps the core-error mapping for a condition the core decided itself', async () => {
    const thrown = new CoreError('ws_ambiguous', 'workspace proj exists on several nodes', {
      candidates: ['alpha', 'beta'],
    })

    const failure = asFailure(await failureOf(thrown))

    expect(failure.code).toBe('ws_ambiguous')
    expect(failure.message).toBe(
      'ws_ambiguous: workspace proj exists on several nodes ({"candidates":["alpha","beta"]})',
    )
    expect(failure.cause).toBe(thrown)
  })

  it('names the smallest change for a counted edit_ambiguous', async () => {
    const thrown = new CoreError('edit_ambiguous', 'src/a.ts contains 3 occurrences', {
      reason: 'edit_ambiguous',
      path: 'src/a.ts',
      matches: 3,
    })

    const failure = asFailure(await failureOf(thrown))

    // The count moves into the sentence, so the raw JSON detail is not repeated.
    expect(failure.message.split('\n')).toEqual([
      'edit_ambiguous: src/a.ts contains 3 occurrences',
      'Note: 3 matches; extend old_string until it is unique, or pass replace_all.',
    ])
    expect(failure.code).toBe('edit_ambiguous')
  })

  it('keeps the JSON detail when a failure counted nothing', async () => {
    const thrown = new CoreError('edit_ambiguous', 'src/a.ts contains 0 occurrences', {
      reason: 'edit_no_match',
      path: 'src/a.ts',
    })

    const failure = asFailure(await failureOf(thrown))

    expect(failure.message).toContain('{"reason":"edit_no_match"')
  })

  it('adds no advice line for a code with no registered family', async () => {
    const thrown = new CoreError('node_required', 'pass node or set anchor', { reason: 'anchor' })

    const failure = asFailure(await failureOf(thrown))

    expect(failure.message).toBe('node_required: pass node or set anchor ({"reason":"anchor"})')
  })

  it('passes a failure it does not own through untouched', async () => {
    const thrown = new Error('port failure')

    expect(await failureOf(thrown)).toBe(thrown)
  })
})
