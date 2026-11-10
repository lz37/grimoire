/**
 * A core failure crossing into dsh: what it keeps.
 *
 * The adapter is the one place a thrown core failure becomes the `HarnessError`
 * dsh routes on, so these cases run the real `toDshTool` boundary and assert what
 * a model and the registry actually see: the wire code, the message, the advice
 * lines, and the structured half that the message has no room for. The last two
 * cases are the partial-result path — a shell that lost its command mid-output
 * returns a result id, and the failure has to say how to read it.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  CoreError,
  OutcomeError,
  Partial,
  type Advisory,
  type Json,
  type ToolContext,
  type ToolSpec,
} from 'arcanist'
import { describe, expect, it } from 'vitest'
import { toDshTool, type ContextFor } from '#dsh-grimoire/adapter/tool'

const exec = {
  signal: new AbortController().signal,
  agent: { id: 'agent-1' },
} as unknown as ToolRunContext

/** One suggestion, with the order and the sentence a family would supply. */
class Note implements Advisory {
  readonly kind: string
  readonly order: number
  readonly #text: string

  constructor(kind: string, order: number, text: string) {
    this.kind = kind
    this.order = order
    this.#text = text
  }

  render(): string {
    return this.#text
  }

  fields(): Json {
    return { kind: this.kind }
  }
}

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

/** The core failure a `HarnessError` still carries. */
function asOutcome(error: HarnessError): OutcomeError {
  const cause = error.cause
  if (!(cause instanceof OutcomeError)) {
    throw new Error(`cause is not an OutcomeError: ${String(cause)}`)
  }
  return cause
}

describe('a core failure crossing into dsh', () => {
  it('keeps the code, the cause and every advice line, in order', async () => {
    const late = new Note('retry', 10, 'Note: three matches (12, 88, 140); extend the literal.')
    const early = new Note(
      'full',
      1,
      'Showing the last 200 lines. Read the rest with result { node: "dev", id: "3-1k" }.',
    )
    // A producer may hand over a frozen list; sorting must copy it, never the
    // other way round.
    const advisories = Object.freeze([late, early])
    const data = { candidates: [12, 88, 140] }
    const thrown = new OutcomeError('edit_ambiguous', 'three matches', data, advisories)

    const failure = asFailure(await failureOf(thrown, { anchor: 'dev' }))

    expect(failure.code).toBe('edit_ambiguous')
    expect(failure.message.split('\n')).toEqual([
      'edit_ambiguous: three matches',
      early.render(),
      late.render(),
    ])
    expect(failure.cause).toBe(thrown)
    expect(asOutcome(failure).data).toEqual(data)
    // The producer's list is untouched: the same members in the same order.
    expect(advisories[0]).toBe(late)
    expect(advisories[1]).toBe(early)
  })

  it('names the stored result a failed shell already sealed', async () => {
    const thrown = new OutcomeError(
      'timeout',
      'command exceeded its 120000 ms budget',
      { reason: 'command_timeout', id: '3-1k', stdout: 'a\nb\n', stderr: '', facts: {} },
      [],
    )

    const failure = asFailure(await failureOf(thrown, { anchor: 'dev' }))

    expect(failure.code).toBe('timeout')
    expect(failure.message).toBe(
      [
        'timeout: command exceeded its 120000 ms budget',
        'Output incomplete; read result { node: "dev", id: "3-1k", selector: ["1-200"] }.',
      ].join('\n'),
    )
    expect(asOutcome(failure).data).toEqual({
      reason: 'command_timeout',
      id: '3-1k',
      stdout: 'a\nb\n',
      stderr: '',
      facts: {},
    })
  })

  it('addresses the stored result on the node the call named', async () => {
    const thrown = new OutcomeError('timeout', 'stopped', { id: '9-2' }, [])

    const failure = asFailure(await failureOf(thrown, { anchor: 'dev', args: { node: 'beta' } }))

    expect(failure.message).toBe(
      [
        'timeout: stopped',
        'Output incomplete; read result { node: "beta", id: "9-2", selector: ["1-200"] }.',
      ].join('\n'),
    )
  })

  it('adds no read line for a failure that stored nothing', async () => {
    // `data` is a JSON value on the wire; the union stays explicit so the
    // negative cases are the shapes the node actually sends.
    const cases: Array<Record<string, string> | undefined> = [
      undefined,
      { reason: 'spawn_failed' },
      { id: '' },
    ]
    for (const data of cases) {
      const failure = asFailure(
        await failureOf(new OutcomeError('upstream_error', 'x', data, []), { anchor: 'dev' }),
      )
      expect(failure.message, JSON.stringify(data)).toBe('upstream_error: x')
    }
  })

  it('leaves the stop threshold to its own sentence', async () => {
    const thrown = new OutcomeError(
      'upstream_error',
      'output too large: the command was stopped',
      { reason: 'output_too_large', id: '3-1k' },
      [],
    )

    const failure = asFailure(await failureOf(thrown, { anchor: 'dev' }))

    // `Stopped` says how much output the node ended on; describing that as an
    // incomplete stream would misread a deliberate decision.
    expect(failure.message).toBe('upstream_error: output too large: the command was stopped')
  })

  it('does not print the read line twice when the failure already carries it', async () => {
    const carried = new Partial({ node: 'dev', id: '3-1k' })
    const thrown = new OutcomeError('timeout', 'stopped', { id: '3-1k' }, [carried])

    const failure = asFailure(await failureOf(thrown, { anchor: 'dev' }))

    expect(failure.message.split('\n')).toEqual(['timeout: stopped', carried.render()])
  })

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

  it('passes a failure it does not own through untouched', async () => {
    const thrown = new Error('port failure')

    expect(await failureOf(thrown)).toBe(thrown)
  })
})
