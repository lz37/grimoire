import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { memoryOperations } from '#arcanist/operations/memory'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLinePage } from '#arcanist/selection/core'

import { makeContext } from '../support/context.js'

import type { MemoryCapabilities, MemoryRequest, MemoryResult } from 'legendlore'

import type { Json } from '#arcanist/domain/errors'
import type { MemoryPort } from '#arcanist/ports/memory'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { PublishedMemorySnapshot } from '#arcanist/runtime/result-index'
import type { OperationContext } from '#arcanist/tools/pipeline'

const TARGET = { kind: 'node', node: 'alpha' } as const
const PATH = '0123456789abcdef0123456789abcdef'

function recallResult(items: MemoryResult['items']): MemoryResult {
  return { source: 'local', items: items ?? [] }
}

function context(
  result: MemoryResult,
  options: {
    readonly capabilities?: MemoryCapabilities
  } = {},
) {
  const executeMemory = vi.fn(async (_request: MemoryRequest) => result)
  const publishMemorySnapshot = vi.fn(
    async (_body: string): Promise<PublishedMemorySnapshot | undefined> => ({
      path: PATH,
      bytes: 1,
      lines: 1,
    }),
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This operation touches only memory execution and snapshot publication.
  const dispatch = { executeMemory, publishMemorySnapshot } as unknown as Dispatch
  const memory: MemoryPort = {
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    canWrite: () => true,
    available: () => true,
    execute: async () => result,
  }
  const ctx: OperationContext = {
    ...makeContext({ memory }),
    target: TARGET,
    dispatch,
    memory,
  }
  return { ctx, executeMemory, publishMemorySnapshot }
}

function longItems(): NonNullable<MemoryResult['items']> {
  const text = '\u754c'.repeat(8_000)
  return [
    {
      id: 'first',
      revision: 'rev-1',
      kind: 'record',
      text: `first ${text}`,
      time: '2026-01-02T00:00:00Z',
      actions: [],
    },
    {
      id: 'second',
      revision: 'rev-2',
      kind: 'record',
      text: `second ${text}`,
      time: '2026-01-01T00:00:00Z',
      actions: [],
    },
  ]
}

describe('recall result publication', () => {
  it('forwards match and returns small recalls inline without a result address', async () => {
    const result = recallResult([
      {
        id: 'one',
        revision: 'rev-1',
        kind: 'record',
        text: 'small note',
        time: '2026-01-02T00:00:00Z',
        actions: [],
      },
    ])
    const { ctx, executeMemory, publishMemorySnapshot } = context(result)

    const produced = await memoryOperations['memory.recall'](
      { query: 'note', limit: 2, match: 'all', selector: ['raw'] },
      ctx,
    )

    expect(executeMemory).toHaveBeenCalledWith({
      action: 'recall',
      query: 'note',
      limit: 2,
      match: 'all',
    })
    expect(publishMemorySnapshot).not.toHaveBeenCalled()
    expect(produced.value).not.toHaveProperty('next_selector')
    expect(produced.execution).toBeUndefined()
    expect(produced.text).toContain('"id":"one"')
  })

  it('stores the complete UTF-8 recall document once and publishes a trusted result address', async () => {
    const items = longItems()
    const result = recallResult(items)
    const { ctx, executeMemory, publishMemorySnapshot } = context(result)

    const produced = await memoryOperations['memory.recall']({ match: 'any' }, ctx)

    const { items: _items, ...receipt } = result
    const expected = [JSON.stringify(receipt), ...items.map((item) => JSON.stringify(item))].join(
      '\n',
    )
    expect(Buffer.byteLength(expected)).toBeGreaterThan(46_000)
    expect(executeMemory).toHaveBeenCalledTimes(1)
    expect(publishMemorySnapshot).toHaveBeenCalledTimes(1)
    expect(publishMemorySnapshot).toHaveBeenCalledWith(expected)
    const stored = produced.execution?.stored
    expect(stored).toMatchObject({ target: 'result', path: PATH })
    expect(stored?.selector[0]).toMatch(/^folded:1-\d+$/u)
    expect(stored?.selector[0]).not.toBe('folded:1-2000')
    expect(produced.value).not.toHaveProperty('next_selector')
    expect(produced.value).not.toHaveProperty('items')
    expect(produced.value).toMatchObject({
      truncated: true,
      stored: { target: 'result', path: PATH, selector: stored?.selector },
    })
    expect(produced.history).toMatchObject({ complete: true })
    expect(produced.text).toContain('preview shortened')
    expect(produced.text).toContain(`stored: read { target: "result", path: "${PATH}"`)
    expect(produced.text?.length).toBeLessThan(Buffer.byteLength(expected))
  })

  it('keeps an upstream partial recall incomplete after storing its snapshot', async () => {
    const result: MemoryResult = {
      ...recallResult(longItems()),
      status: 'partial',
      note: '1 of 2 selected memory targets were unavailable.',
    }
    const { ctx } = context(result)

    const produced = await memoryOperations['memory.recall']({ match: 'any' }, ctx)

    expect(produced.execution?.stored?.path).toBe(PATH)
    expect(produced.value).toMatchObject({
      status: 'partial',
      note: '1 of 2 selected memory targets were unavailable.',
      truncated: true,
      stored: { target: 'result', path: PATH },
    })
    expect(produced.history).toMatchObject({ complete: false })
    expect(produced.history?.receipt).toContain('read { target: "result"')
  })

  it('generates a bounded folded recovery selector for a shortened UTF-8 preview', async () => {
    const items = [
      {
        id: 'huge',
        revision: 'rev-huge',
        kind: 'record' as const,
        text: '\u754c'.repeat(20_000),
        time: '2026-01-02T00:00:00Z',
        actions: [],
      },
    ]
    const result = recallResult(items)
    const { ctx } = context(result)

    const produced = await memoryOperations['memory.recall']({ match: 'any' }, ctx)
    const selector = produced.execution?.stored?.selector

    expect(selector).toHaveLength(1)
    const token = selector?.[0]
    expect(token).toMatch(/^folded:1-\d+$/u)
    if (token === undefined) throw new Error('missing recovery selector')
    const bound = Number(token.split('-')[1])
    expect(bound).toBeGreaterThan(0)
    expect(bound).toBeLessThan(84)
    const { items: _items, ...receipt } = result
    const fullText = [JSON.stringify(receipt), ...items.map((entry) => JSON.stringify(entry))].join(
      '\n',
    )
    const page = readLinePage(fullText, selector, READ_CAPABILITIES['result.read'])
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(46_000)
    expect(page.next_selector).toBeDefined()
    expect(produced.text).toContain('preview shortened')
  })

  it('continues a truncated selector page while exposing the preview page to JSON callers', async () => {
    const items = Array.from({ length: 4 }, (_, index) => ({
      id: `item-${index}`,
      revision: `rev-${index}`,
      kind: 'record' as const,
      text: `note ${index}`,
      time: '2026-01-02T00:00:00Z',
      actions: [],
    }))
    const { ctx, publishMemorySnapshot, executeMemory } = context(recallResult(items))

    const produced = await memoryOperations['memory.recall'](
      { match: 'any', selector: ['1-1'] },
      ctx,
    )

    expect(executeMemory).toHaveBeenCalledTimes(1)
    expect(publishMemorySnapshot).toHaveBeenCalledTimes(1)
    expect(produced.value).not.toHaveProperty('next_selector')
    expect(produced.execution).toEqual({
      target: 'node:alpha',
      stored: { target: 'result', path: PATH, selector: ['2-2'] },
    })
    expect(produced.value).toMatchObject({
      stored: { target: 'result', path: PATH, selector: ['1-1'] },
    })
    expect(produced.text).toContain('next: read')
  })

  it('does not fabricate an address or claim completeness when publication fails', async () => {
    const { ctx, publishMemorySnapshot } = context(recallResult(longItems()))
    publishMemorySnapshot.mockResolvedValue(undefined)

    const produced = await memoryOperations['memory.recall']({ match: 'any' }, ctx)

    expect(publishMemorySnapshot).toHaveBeenCalledTimes(1)
    expect(produced.execution).toEqual({
      target: 'node:alpha',
      storageError: 'result_unavailable',
    })
    expect(produced.execution?.stored).toBeUndefined()
    expect(produced.value).not.toHaveProperty('next_selector')
    expect(produced.value).toMatchObject({
      truncated: true,
      storageError: 'result_unavailable',
    })
    expect(produced.text).toContain('incomplete')
    expect(produced.text).not.toContain('read { target: "result"')
    expect(produced.text).not.toContain(PATH)
  })

  it('keeps the Code Mode structured path without result publication', async () => {
    const result = recallResult(longItems())
    const { ctx, publishMemorySnapshot } = context(result)
    const program = { maxBytes: 200_000 }

    const produced = await memoryOperations['memory.recall']({ match: 'any' }, { ...ctx, program })

    expect(publishMemorySnapshot).not.toHaveBeenCalled()
    expect(produced.execution).toBeUndefined()
    expect(produced.program).toEqual({ status: 'complete', value: result })
  })

  const invalidRecallArgs: readonly Readonly<Record<string, Json>>[] = [
    { receipt: 'saved', query: 'note' },
    { receipt: 'saved', limit: 1 },
    { receipt: 'saved', match: 'all' },
    { match: 'some' },
  ]
  it.each(invalidRecallArgs)(
    'rejects invalid recall arguments before the provider: %j',
    async (args) => {
      const { ctx, executeMemory } = context(recallResult([]))

      await expect(memoryOperations['memory.recall'](args, ctx)).rejects.toMatchObject({
        code: 'bad_frame',
      })
      expect(executeMemory).not.toHaveBeenCalled()
    },
  )
})

describe('memory delete scope capability', () => {
  it('maps an absent scope to record on a local provider', async () => {
    const { ctx, executeMemory } = context(recallResult([]), {
      capabilities: { sourceDelete: false },
    })

    await memoryOperations['memory.delete']({ id: 'first', revision: 'rev-1' }, ctx)

    expect(executeMemory).toHaveBeenCalledWith({
      action: 'memory_delete',
      id: 'first',
      revision: 'rev-1',
      scope: 'record',
    })
    await expect(async () =>
      memoryOperations['memory.delete']({ id: 'first', revision: 'rev-1', scope: 'source' }, ctx),
    ).rejects.toMatchObject({ code: 'bad_frame' })
  })

  it('requires record or source scope when the provider can delete a source', async () => {
    const { ctx, executeMemory } = context(recallResult([]), {
      capabilities: { sourceDelete: true },
    })

    await expect(async () =>
      memoryOperations['memory.delete']({ id: 'first', revision: 'rev-1' }, ctx),
    ).rejects.toBeInstanceOf(CoreError)
    await memoryOperations['memory.delete'](
      { id: 'first', revision: 'rev-1', scope: 'source' },
      ctx,
    )
    expect(executeMemory).toHaveBeenCalledWith({
      action: 'memory_delete',
      id: 'first',
      revision: 'rev-1',
      scope: 'source',
    })
  })
})
