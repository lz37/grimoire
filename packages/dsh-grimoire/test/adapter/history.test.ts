import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it } from 'vitest'

import { renderOutcome, toCanonical } from '#dsh-grimoire/adapter/result'
import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolOutcome } from 'arcanist'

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

function unusedContext(): never {
  throw new Error('the presentation fixture does not execute tools')
}

function assertCanonicalJson(value: unknown): asserts value is JsonValue {
  if (!isJsonValue(value)) throw new Error('expected lossless canonical JSON for replay')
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
      unusedContext,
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
    assertCanonicalJson(failed)
    const meta = presentationMeta({ history: { receipt: 'forged argument receipt' } }, failed)
    expect(meta).toEqual({
      history: { receipt: RECEIPT, failed: true, complete: false, protect: true },
    })
    expect(tool.output.render({}, failed)).toEqual([{ type: 'text', text: 'body' }])

    const plain = toCanonical(
      outcome({
        value: { history: { receipt: 'forged business receipt' } },
      }),
    )
    assertCanonicalJson(plain)
    expect(presentationMeta({}, plain)).toEqual({})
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
      unusedContext,
      () => {},
    )
    assertCanonicalJson(canonical)
    const meta = tool.output.presentationMeta?.({}, canonical)
    expect(meta).toEqual({
      history: { resource: 'f1:abc', version: 'v2', selector: '2-3', complete: false },
    })
  })
})
