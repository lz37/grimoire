import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import {
  SIGIL_FAILURE_DETAILS_MAX_CHARS,
  SigilToolErrorBoundary,
} from '#dsh-grimoire/tools/harness'

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  ToolDefinition,
  ToolExecutionFailure,
  ToolExecutionToken,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools'

import type { SigilFailureDetails } from '#dsh-grimoire/tools/harness'

function execFor(token: ToolExecutionToken): ToolRunContext {
  return { token, signal: new AbortController().signal } as unknown as ToolRunContext
}

function failureResult(error: SigilError): ToolExecutionFailure {
  return {
    isError: true,
    error: {
      message: error.message,
      info: { name: error.name, code: error.code },
    },
    content: [{ type: 'text', text: `Error: ${error.message}` }],
  }
}

function detailText(content: ContentBlock[] | undefined): string {
  const last = content?.[content.length - 1]
  expect(last?.type).toBe('text')
  if (last?.type !== 'text') throw new Error('expected an appended text detail block')
  return last.text
}

function failingTool(error: SigilError, name = 'fixture'): ToolDefinition {
  return {
    name,
    description: 'Failure projection fixture',
    parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    async execute() {
      throw error
    },
  } as unknown as ToolDefinition
}

describe('SigilToolErrorBoundary', () => {
  it('appends structured SigilError data to model-facing failure content', async () => {
    const boundary = new SigilToolErrorBoundary()
    const error = new SigilError('ws_unknown', 'no workspace named proj', {
      data: { known: ['docs', 'scratch'] },
    })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'ws_unknown' })

    expect(tool.finalizeContent?.(exec, result)).toEqual([
      ...result.content,
      {
        type: 'text',
        text: 'Sigil error details (ws_unknown):\n{\n  "known": [\n    "docs",\n    "scratch"\n  ]\n}',
      },
    ])
  })

  it('consumes captured details on the first finalization only', async () => {
    const boundary = new SigilToolErrorBoundary()
    const error = new SigilError('ws_unknown', 'no workspace named proj', {
      data: { attempt: 1 },
    })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'ws_unknown' })

    expect(tool.finalizeContent?.(exec, result)).toEqual([
      ...result.content,
      { type: 'text', text: 'Sigil error details (ws_unknown):\n{\n  "attempt": 1\n}' },
    ])
    expect(tool.finalizeContent?.(exec, result)).toBeUndefined()
  })

  it('drops stale details when the capture is cleared', async () => {
    const boundary = new SigilToolErrorBoundary()
    const error = new SigilError('ws_unknown', 'no workspace named proj', {
      data: { attempt: 1 },
    })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'ws_unknown' })
    boundary.clear(exec.token)

    expect(tool.finalizeContent?.(exec, result)).toBeUndefined()
  })

  it('drops every capture when the owning plugin is disposed', async () => {
    const boundary = new SigilToolErrorBoundary()
    const firstError = new SigilError('ws_unknown', 'missing first workspace', {
      data: { which: 'first' },
    })
    const secondError = new SigilError('node_offline', 'missing second node', {
      data: { which: 'second' },
    })
    const firstTool = boundary.adapt(failingTool(firstError, 'first'))
    const secondTool = boundary.adapt(failingTool(secondError, 'second'))
    const firstExec = execFor(Symbol('first') as ToolExecutionToken)
    const secondExec = execFor(Symbol('second') as ToolExecutionToken)

    await Promise.all([
      expect(firstTool.execute({}, firstExec)).rejects.toMatchObject({ code: 'ws_unknown' }),
      expect(secondTool.execute({}, secondExec)).rejects.toMatchObject({ code: 'node_offline' }),
    ])
    boundary.clearAll()

    expect(firstTool.finalizeContent?.(firstExec, failureResult(firstError))).toBeUndefined()
    expect(secondTool.finalizeContent?.(secondExec, failureResult(secondError))).toBeUndefined()
  })

  it('keeps concurrent failures isolated when finalized out of order', async () => {
    const boundary = new SigilToolErrorBoundary()
    const firstError = new SigilError('ws_unknown', 'missing first workspace', {
      data: { which: 'first' },
    })
    const secondError = new SigilError('node_offline', 'missing second node', {
      data: { which: 'second' },
    })
    const firstTool = boundary.adapt(failingTool(firstError, 'first'))
    const secondTool = boundary.adapt(failingTool(secondError, 'second'))
    const firstExec = execFor(Symbol('first') as ToolExecutionToken)
    const secondExec = execFor(Symbol('second') as ToolExecutionToken)

    await Promise.all([
      expect(firstTool.execute({}, firstExec)).rejects.toMatchObject({ code: 'ws_unknown' }),
      expect(secondTool.execute({}, secondExec)).rejects.toMatchObject({ code: 'node_offline' }),
    ])

    const secondContent = secondTool.finalizeContent?.(secondExec, failureResult(secondError))
    const firstContent = firstTool.finalizeContent?.(firstExec, failureResult(firstError))

    expect(detailText(secondContent)).toBe(
      'Sigil error details (node_offline):\n{\n  "which": "second"\n}',
    )
    expect(detailText(firstContent)).toBe(
      'Sigil error details (ws_unknown):\n{\n  "which": "first"\n}',
    )
  })

  it('never attaches stale details to a replaced final error', async () => {
    const boundary = new SigilToolErrorBoundary()
    const error = new SigilError('ws_unknown', 'no workspace named proj', {
      data: { known: ['docs'] },
    })
    const tool = boundary.adapt(failingTool(error))

    const replacedExec = execFor(Symbol('replaced') as ToolExecutionToken)
    await expect(tool.execute({}, replacedExec)).rejects.toMatchObject({ code: 'ws_unknown' })

    const replaced = new SigilError('node_offline', 'node went away', { data: { host: 'a' } })
    expect(tool.finalizeContent?.(replacedExec, failureResult(replaced))).toBeUndefined()
    // The mismatched finalization still consumed the capture.
    expect(tool.finalizeContent?.(replacedExec, failureResult(error))).toBeUndefined()

    const rewordedExec = execFor(Symbol('reworded') as ToolExecutionToken)
    await expect(tool.execute({}, rewordedExec)).rejects.toMatchObject({ code: 'ws_unknown' })

    const reworded = new SigilError('ws_unknown', 'the proj workspace is unknown')
    expect(tool.finalizeContent?.(rewordedExec, failureResult(reworded))).toBeUndefined()
  })

  it('uses an injected encoder for failure details', async () => {
    const seen: SigilFailureDetails[] = []
    const boundary = new SigilToolErrorBoundary((details) => {
      seen.push(details)
      return { type: 'text', text: `custom ${details.code}: ${details.message}` }
    })
    const error = new SigilError('ws_unknown', 'no workspace named proj', {
      data: { known: ['docs'] },
    })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'ws_unknown' })

    expect(tool.finalizeContent?.(exec, result)).toEqual([
      ...result.content,
      { type: 'text', text: 'custom ws_unknown: no workspace named proj' },
    ])
    expect(seen).toEqual([
      { code: 'ws_unknown', message: 'no workspace named proj', data: { known: ['docs'] } },
    ])
  })

  it('marks oversized default details as truncated', async () => {
    const boundary = new SigilToolErrorBoundary()
    const data = { blob: 'x'.repeat(SIGIL_FAILURE_DETAILS_MAX_CHARS) }
    const error = new SigilError('overloaded', 'node sent a large body', { data })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    expect(JSON.stringify(data).length).toBeGreaterThan(SIGIL_FAILURE_DETAILS_MAX_CHARS)
    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'overloaded' })

    const text = detailText(tool.finalizeContent?.(exec, result))
    expect(text.startsWith('Sigil error details (overloaded), truncated:\n')).toBe(true)
    expect(text.endsWith('\n…')).toBe(true)
    expect(text.length).toBeLessThan(SIGIL_FAILURE_DETAILS_MAX_CHARS + 128)
  })

  it('keeps default failure content when details cannot be serialized', async () => {
    const boundary = new SigilToolErrorBoundary()
    const data: Record<string, unknown> = { reason: 'cycle' }
    data.self = data
    const error = new SigilError('bad_frame', 'node sent a cycle', { data })
    const tool = boundary.adapt(failingTool(error))
    const exec = execFor(Symbol('call') as ToolExecutionToken)
    const result = failureResult(error)

    await expect(tool.execute({}, exec)).rejects.toMatchObject({ code: 'bad_frame' })

    // `undefined` leaves dsh's own failure content in place instead of raising.
    let projected: ContentBlock[] | undefined
    expect(() => {
      projected = tool.finalizeContent?.(exec, result)
    }).not.toThrow()
    expect(projected).toBeUndefined()
    expect(result.content).toEqual([{ type: 'text', text: 'Error: node sent a cycle' }])
  })
})
