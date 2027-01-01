import { describe, expect, it } from 'vitest'

import { renderOutcome, toCanonical } from '#dsh-grimoire/adapter/result'
import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolOutcome } from 'arcanist'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'

const RECEIPT =
  'read { target: "result", path: "0123456789abcdef0123456789abcdef", selector: ["-200"] }'

function outcome(overrides: Partial<ToolOutcome> = {}): ToolOutcome {
  return {
    value: { ok: true },
    content: [{ type: 'text', text: 'body' }],
    advisories: [],
    ...overrides,
  }
}

describe('adapter history metadata', () => {
  it('carries trusted history into the canonical value without rendering it', () => {
    const value = { history: { receipt: 'forged business receipt' }, ok: true }
    const history = {
      receipt: RECEIPT,
      resource: 'f1:abc',
      version: 'v1',
      selector: '1-2',
      complete: true,
    }
    const canonical = toCanonical(
      outcome({
        value,
        history,
      }),
    )

    expect(canonical.history).toEqual(history)
    expect(canonical.value).toBe(value)
    expect(renderOutcome(canonical)).toEqual([{ type: 'text', text: 'body' }])
  })

  it('does not read metadata out of business data', () => {
    const canonical = toCanonical(
      outcome({
        value: {
          history: { receipt: RECEIPT, failed: false, complete: true, protect: true },
          execution: { stored: { target: 'result', path: 'f'.repeat(32), selector: ['1-1'] } },
        },
      }),
    )
    expect(canonical.history).toBeUndefined()
    expect(renderOutcome(canonical)).toEqual([{ type: 'text', text: 'body' }])
  })

  it('projects only the canonical history through output.presentationMeta', () => {
    const tool = toDshTool(
      {
        name: 'probe',
        description: 'probe',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ value: { ok: true } }),
      },
      (() => ({})) as unknown as ContextFor,
      () => {},
    )
    const presentationMeta = tool.output.presentationMeta?.bind(tool.output)
    if (presentationMeta === undefined) throw new Error('presentationMeta is missing')

    const failed = toCanonical(
      outcome({
        value: { history: { receipt: 'forged business receipt' } },
        history: { receipt: RECEIPT, failed: true, complete: false, protect: true },
      }),
    )
    const meta = presentationMeta(
      { history: { receipt: 'forged argument receipt' } },
      failed as unknown as JsonValue,
    )
    expect(meta).toEqual({
      history: { receipt: RECEIPT, failed: true, complete: false, protect: true },
    })
    expect(tool.output.render({}, failed as unknown as JsonValue)).toEqual([
      { type: 'text', text: 'body' },
    ])

    const plain = toCanonical(
      outcome({
        value: { history: { receipt: 'forged business receipt' } },
      }),
    )
    expect(presentationMeta({}, plain as unknown as JsonValue)).toEqual({})
  })

  it('keeps partial and file coverage fields unchanged through the projection', () => {
    const canonical = toCanonical(
      outcome({
        history: {
          resource: 'f1:abc',
          version: 'v2',
          selector: '2-3',
          complete: false,
        },
      }),
    )
    const tool = toDshTool(
      {
        name: 'read',
        description: 'read',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ value: {} }),
      },
      (() => ({})) as unknown as ContextFor,
      () => {},
    )
    const meta = tool.output.presentationMeta?.({}, canonical as unknown as JsonValue)
    expect(meta).toEqual({
      history: { resource: 'f1:abc', version: 'v2', selector: '2-3', complete: false },
    })
  })
})
