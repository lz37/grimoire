import { isDeepStrictEqual } from 'node:util'

import { ToolCallId } from '@deepseek-ai/dsh-llm'

import { invalidResponse, readEvents } from '#modify-memory/native/transport'
import { count, isItem, isWindow, nonempty, record, usage } from '#modify-memory/native/wire'

import type { ContentBlock, StreamChunk } from '@deepseek-ai/dsh-llm'

import type { Route } from '#modify-memory/native/config'
import type { Item } from '#modify-memory/native/wire'

interface Visible {
  readonly kind: 'text' | 'reasoning'
  readonly text: string
  readonly key: string
}

interface OpenBlock {
  readonly index: number
  readonly kind: Visible['kind']
  text: string
}

interface StreamedItem {
  readonly id: string
  type?: string
  done?: Item
}

function* visible(item: Item, index: number): Generator<Visible> {
  if (item.type === 'message' && item.role === 'assistant') {
    if (typeof item.content === 'string') {
      yield { kind: 'text', text: item.content, key: `${index}:content:0` }
      return
    }
    for (const [partIndex, part] of item.content.entries()) {
      if (part.type === 'output_text')
        yield { kind: 'text', text: part.text, key: `${index}:content:${partIndex}` }
      if (part.type === 'refusal')
        yield { kind: 'text', text: part.refusal, key: `${index}:content:${partIndex}` }
    }
  } else if (item.type === 'reasoning') {
    for (const [partIndex, part] of item.summary.entries()) {
      if (part.type === 'summary_text')
        yield { kind: 'reasoning', text: part.text, key: `${index}:summary:${partIndex}` }
    }
    for (const [partIndex, part] of item.content?.entries() ?? []) {
      if (part.type === 'reasoning_text')
        yield { kind: 'reasoning', text: part.text, key: `${index}:content:${partIndex}` }
    }
  }
}

/** The terminal output is the single ordered source of truth; deltas are for presentation. */
class ResponseView {
  #serial = 0
  #open = new Map<string, OpenBlock>()
  #observed = new Map<number, StreamedItem>()

  #item(index: number, id: string): StreamedItem {
    const old = this.#observed.get(index)
    if (old !== undefined) {
      if (old.id !== id)
        throw invalidResponse('Native Responses changed a streamed output item identity.')
      return old
    }
    const item = { id }
    this.#observed.set(index, item)
    return item
  }

  observe(event: Record<string, unknown>): void {
    if (
      !count(event.output_index) ||
      !record(event.item) ||
      !nonempty(event.item.id) ||
      !nonempty(event.item.type)
    ) {
      throw invalidResponse('Native Responses sent a malformed output item event.')
    }
    const item = this.#item(event.output_index, event.item.id)
    if (item.type !== undefined && item.type !== event.item.type) {
      throw invalidResponse('Native Responses changed a streamed output item type.')
    }
    item.type = event.item.type
    if (event.type === 'response.output_item.done') {
      if (item.done !== undefined || !isItem(event.item)) {
        throw invalidResponse(
          'Native Responses sent a duplicate or malformed completed output item.',
        )
      }
      item.done = event.item
    }
  }

  *delta(
    event: Record<string, unknown>,
    kind: Visible['kind'],
    section: 'content' | 'summary',
  ): Generator<StreamChunk> {
    const index = section === 'content' ? event.content_index : event.summary_index
    if (
      !count(event.output_index) ||
      !nonempty(event.item_id) ||
      !count(index) ||
      typeof event.delta !== 'string'
    ) {
      throw invalidResponse('Native Responses sent a malformed text delta.')
    }
    this.#item(event.output_index, event.item_id)
    const key = `${event.output_index}:${section}:${index}`
    let block = this.#open.get(key)
    if (block === undefined) {
      block = { kind, index: this.#serial++, text: '' }
      this.#open.set(key, block)
      yield { type: 'block-start', index: block.index, blockType: kind }
    } else if (block.kind !== kind) {
      throw invalidResponse('Native Responses changed a streamed content type.')
    }
    block.text += event.delta
    yield {
      type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
      index: block.index,
      text: event.delta,
    }
  }

  verify(output: readonly Item[]): void {
    for (const [index, expected] of this.#observed) {
      const actual = output[index]
      if (
        actual?.id !== expected.id ||
        (expected.type !== undefined && actual.type !== expected.type) ||
        (expected.done !== undefined && !isDeepStrictEqual(expected.done, actual))
      ) {
        throw invalidResponse('Native Responses terminal output disagreed with streamed items.')
      }
    }
    let found = 0
    for (const [index, item] of output.entries()) {
      for (const part of visible(item, index)) {
        const open = this.#open.get(part.key)
        if (open === undefined) continue
        found++
        if (open.kind !== part.kind || !part.text.startsWith(open.text)) {
          throw invalidResponse('Native Responses terminal output disagreed with streamed text.')
        }
      }
    }
    if (found !== this.#open.size)
      throw invalidResponse('Native Responses terminal output omitted streamed text.')
  }

  *finish(output: readonly Item[]): Generator<StreamChunk> {
    for (const [index, item] of output.entries()) {
      for (const part of visible(item, index)) {
        const open = this.#open.get(part.key)
        const blockIndex = open?.index ?? this.#serial++
        if (open === undefined)
          yield { type: 'block-start', index: blockIndex, blockType: part.kind }
        const suffix = part.text.slice(open?.text.length ?? 0)
        if (suffix.length !== 0) {
          yield {
            type: part.kind === 'text' ? 'text-delta' : 'reasoning-delta',
            index: blockIndex,
            text: suffix,
          }
        }
        yield { type: 'block-end', index: blockIndex, block: { type: part.kind, text: part.text } }
      }
      if (item.type !== 'function_call') continue
      const blockIndex = this.#serial++
      const id = ToolCallId(item.call_id)
      const block: ContentBlock = {
        type: 'tool-call',
        id,
        name: item.name,
        arguments: item.arguments,
      }
      yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: blockIndex,
        id,
        name: item.name,
        argumentsDelta: item.arguments,
      }
      yield { type: 'block-end', index: blockIndex, block }
    }
  }
}

export async function* streamResponse(
  response: Response,
  signal: AbortSignal,
  policy: {
    route: Route
    mode: 'generate' | 'automatic' | 'compact'
    input?: readonly Item[]
    settledCalls?: ReadonlySet<string>
  },
  complete: (items: readonly Item[], compactAt: number) => void,
): AsyncGenerator<StreamChunk> {
  const view = new ResponseView()
  for await (const payload of readEvents(response, signal)) {
    if (!record(payload) || !nonempty(payload.type)) {
      throw invalidResponse('Native Responses returned a malformed SSE event.')
    }
    switch (payload.type) {
      case 'response.output_item.added':
      case 'response.output_item.done':
        view.observe(payload)
        break
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        yield* view.delta(payload, 'text', 'content')
        break
      case 'response.reasoning_summary_text.delta':
        yield* view.delta(payload, 'reasoning', 'summary')
        break
      case 'response.reasoning_text.delta':
        yield* view.delta(payload, 'reasoning', 'content')
        break
      case 'error':
      case 'response.failed':
      case 'response.incomplete':
        throw invalidResponse('Native Responses did not complete successfully.')
      case 'response.done':
        if (policy.route.protocol !== 'codex') break
      // The Codex login backend may use the legacy terminal envelope.
      case 'response.completed': {
        const terminal = payload.response
        if (
          !record(terminal) ||
          terminal.status !== 'completed' ||
          terminal.error != null ||
          terminal.incomplete_details != null ||
          terminal.model !== policy.route.responseModel ||
          !isWindow(terminal.output)
        ) {
          throw invalidResponse(
            'Native Responses returned an invalid terminal response or an unexpected model.',
          )
        }
        const { output } = terminal
        const compactAt = output.findLastIndex((item) => item.type === 'compaction')
        if (compactAt >= 0 && policy.mode === 'generate') {
          throw invalidResponse('Native Responses produced an unsolicited compaction item.')
        }
        const calls = new Set<string>()
        let inputCalls: Set<string> | undefined
        for (const [index, item] of output.entries()) {
          if (policy.mode === 'compact') break
          if (
            item.type === 'function_call_output' ||
            (item.type === 'message' && item.role !== 'assistant')
          ) {
            throw invalidResponse('Native Responses returned a non-assistant item in a generation.')
          }
          if (item.type === 'function_call') {
            if (inputCalls === undefined && policy.input !== undefined) {
              inputCalls = new Set()
              for (const input of policy.input) {
                if (input.type === 'function_call_output') inputCalls.add(input.call_id)
              }
            }
            if (
              index < compactAt ||
              calls.has(item.call_id) ||
              inputCalls?.has(item.call_id) ||
              policy.settledCalls?.has(item.call_id)
            ) {
              throw invalidResponse(
                'Native Responses would replay an unpaired or duplicate tool call.',
              )
            }
            calls.add(item.call_id)
          }
        }
        view.verify(output)
        const tokens = usage(terminal.usage)
        if (policy.mode !== 'compact') yield* view.finish(output)
        if (tokens !== undefined) yield { type: 'usage', usage: tokens }
        signal.throwIfAborted()
        complete(output, compactAt)
        yield { type: 'finish', reason: { kind: calls.size === 0 ? 'stop' : 'tool-calls' } }
        return
      }
      default:
        // Progress and content boundary events do not supply durable replay items.
        break
    }
  }
  throw invalidResponse('Native Responses stream ended without a complete response.')
}
