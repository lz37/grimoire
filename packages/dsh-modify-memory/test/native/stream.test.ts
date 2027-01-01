import { describe, expect, it } from 'vitest'

import { streamResponse } from '#modify-memory/native/stream'

import type { Route } from '#modify-memory/native/config'
import type { Item } from '#modify-memory/native/wire'

const route: Route = {
  protocol: 'responses',
  provider: 'fixture',
  model: 'fixture-model',
  responseModel: 'fixture-model',
  endpoint: 'http://127.0.0.1:1/v1/responses',
  authorizationDomain: 'fixture-account',
}
const signal = new AbortController().signal
const capsule: Item = { type: 'compaction', id: 'cmp_first', encrypted_content: 'opaque-fixture' }
const answer = {
  type: 'message',
  id: 'visible',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'caf\u00e9', annotations: [] }],
}

function sse(...events: object[]): Response {
  const bytes = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''),
  )
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Break frame delimiters and Unicode scalars independently of event boundaries.
      for (let offset = 0; offset < bytes.length; offset += 5) {
        controller.enqueue(bytes.subarray(offset, offset + 5))
      }
      controller.close()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

function completed(output: readonly object[], type = 'response.completed'): object {
  return { type, response: { model: route.model, status: 'completed', output } }
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const chunks: T[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('native Responses settlement', () => {
  it('retains the ordered terminal items once while emitting the assistant text and callable tool', async () => {
    const output = [
      { type: 'reasoning', id: 'reason_before', summary: [], encrypted_content: 'before-cut' },
      capsule,
      { type: 'configuration_update', id: 'cfg_after', reasoning: { effort: 'high' } },
      { type: 'reasoning', id: 'reason_after', summary: [], encrypted_content: 'after-cut' },
      answer,
      {
        type: 'function_call',
        id: 'function_item',
        name: 'lookup',
        call_id: 'call_next',
        arguments: '{"name":"x"}',
      },
    ]
    const fixed: { items: readonly Item[]; compactAt: number }[] = []
    const chunks = await collect(
      streamResponse(
        sse(
          {
            type: 'response.output_item.added',
            item: { type: capsule.type, id: capsule.id },
            output_index: 1,
          },
          { type: 'response.output_item.done', item: capsule, output_index: 1 },
          {
            type: 'response.output_text.delta',
            output_index: 4,
            content_index: 0,
            item_id: answer.id,
            delta: 'ca',
          },
          {
            type: 'response.output_text.delta',
            output_index: 4,
            content_index: 0,
            item_id: answer.id,
            delta: 'f\u00e9',
          },
          { type: 'response.output_item.done', item: answer, output_index: 4 },
          completed(output),
        ),
        signal,
        { route, mode: 'automatic' },
        (items, compactAt) => {
          fixed.push({ items, compactAt })
        },
      ),
    )
    expect(fixed).toEqual([{ items: output, compactAt: 1 }])
    expect(
      chunks
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join(''),
    ).toBe('caf\u00e9')
    expect(chunks.at(-2)).toEqual({
      type: 'block-end',
      index: 1,
      block: { type: 'tool-call', id: 'call_next', name: 'lookup', arguments: '{"name":"x"}' },
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(JSON.stringify(chunks)).not.toContain(capsule.encrypted_content)
  })

  it('uses the Codex terminal shape only on the Codex route', async () => {
    const outcomes: (readonly Item[])[] = []
    const event = completed([capsule], 'response.done')
    const codex: Route = { ...route, protocol: 'codex', accountId: 'account-a' }
    await collect(
      streamResponse(sse(event), signal, { route: codex, mode: 'compact' }, (items) => {
        outcomes.push(items)
      }),
    )
    await expect(
      collect(
        streamResponse(sse(event), signal, { route, mode: 'automatic' }, (items) => {
          outcomes.push(items)
        }),
      ),
    ).rejects.toThrow('without a complete response')
    expect(outcomes).toEqual([[capsule]])
  })

  it.each([
    [
      { type: 'response.output_item.done', output_index: 0, item: capsule },
      'without a complete response',
    ],
    [completed([capsule, capsule]), 'invalid terminal response'],
    [completed([{ ...capsule, encrypted_content: '' }]), 'invalid terminal response'],
    [
      { type: 'response.failed', response: { status: 'failed', output: [capsule] } },
      'did not complete',
    ],
  ] as const)(
    'rejects a non-recoverable automatic output without installing it',
    async (event, error) => {
      const saved: (readonly Item[])[] = []
      await expect(
        collect(
          streamResponse(sse(event), signal, { route, mode: 'automatic' }, (items) => {
            saved.push(items)
          }),
        ),
      ).rejects.toThrow(error)
      expect(saved).toEqual([])
    },
  )

  it.each([
    { error: { code: 'provider_error' } },
    { incomplete_details: { reason: 'max_output_tokens' } },
  ])(
    'refuses contradictory success before exposing a compacted window or tool',
    async (failure) => {
      const codex: Route = { ...route, protocol: 'codex', accountId: 'account-a' }
      const call = {
        type: 'function_call',
        call_id: 'must-not-dispatch',
        name: 'write',
        arguments: '{}',
      }
      for (const scenario of [
        {
          policy: { route: codex, mode: 'compact' } as const,
          type: 'response.done',
          output: [capsule],
        },
        {
          policy: { route, mode: 'generate' } as const,
          type: 'response.completed',
          output: [call],
        },
      ]) {
        const stream = streamResponse(
          sse({
            type: scenario.type,
            response: {
              status: 'completed',
              model: route.model,
              output: scenario.output,
              ...failure,
            },
          }),
          signal,
          scenario.policy,
          () => {
            throw new Error('invalid terminal settled')
          },
        )
        // oxlint-disable-next-line no-await-in-loop -- Settle each stream before opening the next on the test's shared signal.
        await expect(stream.next()).rejects.toThrow('invalid terminal response')
      }
    },
  )

  it('rejects a reused tool call before the first dispatchable chunk, even if its result was compacted away', async () => {
    const call = {
      type: 'function_call',
      call_id: 'previous-write',
      name: 'write',
      arguments: '{}',
    } as const
    const result = {
      type: 'function_call_output',
      call_id: call.call_id,
      output: 'write completed',
    } as const
    for (const input of [
      { input: [call, result] },
      { input: [capsule], settledCalls: new Set([call.call_id]) },
    ]) {
      const stream = streamResponse(
        sse(completed([call])),
        signal,
        { route, mode: 'generate', ...input },
        () => {
          throw new Error('duplicate tool settled')
        },
      )
      // oxlint-disable-next-line no-await-in-loop -- Settle each stream before opening the next on the test's shared signal.
      await expect(stream.next()).rejects.toThrow('duplicate tool call')
    }
  })

  it('does not accept an unsolicited compaction on a replay-only request', async () => {
    const saved: (readonly Item[])[] = []
    await expect(
      collect(
        streamResponse(sse(completed([capsule])), signal, { route, mode: 'generate' }, (items) => {
          saved.push(items)
        }),
      ),
    ).rejects.toThrow('unsolicited compaction')
    expect(saved).toEqual([])
  })

  it('cancels a blocked response reader without committing provider output', async () => {
    const controller = new AbortController()
    let cancelled = false
    const response = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
      {
        headers: { 'content-type': 'text/event-stream' },
      },
    )
    const saved: (readonly Item[])[] = []
    const pending = collect(
      streamResponse(response, controller.signal, { route, mode: 'automatic' }, (items) => {
        saved.push(items)
      }),
    )
    const reason = new Error('stop blocked response')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(cancelled).toBe(true)
    expect(saved).toEqual([])
  })

  it('does not finish with a tool call if the stream is cancelled after text was delivered', async () => {
    const cancellation = new AbortController()
    const saved: (readonly Item[])[] = []
    const within = streamResponse(
      sse(
        {
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          item_id: answer.id,
          delta: 'ca',
        },
        completed([answer]),
      ),
      cancellation.signal,
      { route, mode: 'automatic' },
      (items) => {
        saved.push(items)
      },
    )
    expect((await within.next()).value).toMatchObject({ type: 'block-start' })
    expect((await within.next()).value).toMatchObject({ type: 'text-delta', text: 'ca' })
    const reason = new Error('fixture cancellation')
    cancellation.abort(reason)
    await expect(collect(within)).rejects.toBe(reason)
    expect(saved).toEqual([])
  })
})
