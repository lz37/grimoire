import { object } from '../harness/arguments.ts'

/** OpenAI Responses wire items used by the compact e2e fixtures. */

export type JsonRecord = Record<string, unknown>

export interface ResponseItem extends JsonRecord {
  readonly id?: string
  readonly type: string
}

export interface CompactionItem extends ResponseItem {
  readonly id: string
  readonly type: 'compaction'
  readonly encrypted_content: string
}

export interface ConfigurationUpdateItem extends ResponseItem {
  readonly type: 'configuration_update'
  readonly reasoning?: { readonly effort?: string; readonly [key: string]: unknown }
  readonly text?: { readonly format?: unknown; readonly [key: string]: unknown }
}

export interface MessageItem extends ResponseItem {
  readonly id: string
  readonly type: 'message'
  readonly role: 'user' | 'assistant' | 'system' | 'developer'
  readonly status?: string
  readonly content: readonly JsonRecord[]
}

export interface ReasoningItem extends ResponseItem {
  readonly id: string
  readonly type: 'reasoning'
  readonly summary?: readonly JsonRecord[]
  readonly content?: readonly JsonRecord[]
  readonly encrypted_content?: string
}

export interface FunctionCallItem extends ResponseItem {
  readonly id: string
  readonly type: 'function_call'
  readonly call_id: string
  readonly name: string
  readonly arguments: string
  readonly status?: string
}

export interface FunctionCallOutputItem extends ResponseItem {
  readonly type: 'function_call_output'
  readonly call_id: string
  readonly output: string
}

export interface Usage {
  readonly input_tokens: number
  readonly output_tokens: number
  readonly total_tokens: number
  readonly input_tokens_details?: JsonRecord
  readonly output_tokens_details?: JsonRecord
}

export const usage = (input = 32, output = 16): Usage => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 0 },
})

export function userMessage(id: string, text: string): MessageItem {
  return {
    id,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [{ type: 'input_text', text }],
  }
}

export function assistantMessage(id: string, text: string, phase?: string): MessageItem {
  return {
    id,
    type: 'message',
    role: 'assistant',
    status: 'completed',
    ...(phase === undefined ? {} : { phase }),
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}

export function reasoningItem(id: string, summary: string, encrypted = opacity(id)): ReasoningItem {
  return {
    id,
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: summary }],
    encrypted_content: encrypted,
  }
}

export function functionCallItem(
  id: string,
  callId: string,
  name: string,
  args: JsonRecord,
): FunctionCallItem {
  return {
    id,
    type: 'function_call',
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  }
}

export function functionCallOutput(callId: string, output: string): FunctionCallOutputItem {
  return { type: 'function_call_output', call_id: callId, output }
}

export function compactionItem(id: string, encrypted = opacity(id)): CompactionItem {
  return { id, type: 'compaction', encrypted_content: encrypted }
}

/** A deterministic opaque-looking value that never embeds readable prompt text. */
export function opacity(seed: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  let state = 0x811c9dc5
  for (const char of seed) {
    state ^= char.codePointAt(0) ?? 0
    state = Math.imul(state, 0x01000193) >>> 0
  }
  let value = ''
  for (let index = 0; index < 48; index += 1) {
    state = Math.imul(state ^ (state >>> 13), 0x5bd1e995) >>> 0
    value += alphabet[state % alphabet.length]
  }
  return `gAAAAAB-${value}`
}

export function configurationUpdate(
  id: string,
  fields: { readonly effort?: string; readonly format?: unknown } = { effort: 'high' },
): ConfigurationUpdateItem {
  return {
    id,
    type: 'configuration_update',
    ...(fields.effort === undefined ? {} : { reasoning: { effort: fields.effort } }),
    ...(fields.format === undefined ? {} : { text: { format: fields.format } }),
  }
}

/** Normalize a Responses request `input` (string or item array) into items. */
export function inputItems(body: JsonRecord): readonly ResponseItem[] {
  const input = body['input']
  if (typeof input === 'string') return [userMessage('input-string', input)]
  if (!Array.isArray(input)) return []
  return input.flatMap((value): ResponseItem[] => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
    const item = value as JsonRecord
    if (typeof item['type'] !== 'string') {
      if (item['role'] === 'user' || item['role'] === 'assistant') {
        return [
          {
            ...item,
            type: 'message',
            id: typeof item['id'] === 'string' ? item['id'] : '',
          },
        ]
      }
      return []
    }
    return [item as ResponseItem]
  })
}

export function itemsOfType<T extends ResponseItem = ResponseItem>(
  body: JsonRecord,
  type: string,
): T[] {
  return inputItems(body).filter((item): item is T => item.type === type)
}

export function itemText(item: ResponseItem): string {
  const content = item['content']
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return ''
      const record = block as JsonRecord
      return typeof record['text'] === 'string' ? record['text'] : ''
    })
    .join('')
}

export function itemIds(body: JsonRecord): string[] {
  return inputItems(body).map((item) => {
    const callId = item['call_id']
    return item.id ?? `${item.type}:${typeof callId === 'string' ? callId : ''}`
  })
}

export function serialized(body: unknown): string {
  return JSON.stringify(body)
}

/** SSE frame writer shared by the provider and the stripping proxy. */
export function sseFrame(event: string | undefined, data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data)
  return `${event === undefined ? '' : `event: ${event}\n`}data: ${payload}\n\n`
}

export interface SseEvent {
  readonly event?: string
  readonly data: JsonRecord | string
}

export function responseObject(options: {
  readonly id: string
  readonly model: string
  readonly status?: string
  readonly output: readonly ResponseItem[]
  readonly error?: JsonRecord
  readonly incomplete?: JsonRecord
  readonly usage?: Usage
}): JsonRecord {
  return {
    id: options.id,
    object: 'response',
    created_at: 1_700_000_000,
    status: options.status ?? 'completed',
    model: options.model,
    output: options.output,
    ...(options.error === undefined ? {} : { error: options.error }),
    ...(options.incomplete === undefined ? {} : { incomplete_details: options.incomplete }),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
  }
}

/**
 * Produce a realistic Responses SSE event sequence: item lifecycle events and
 * deltas, then the authoritative terminal `response.completed` carrying the
 * same item objects and IDs. A conforming consumer must not append an item
 * twice when it observes both the stream events and terminal output.
 */
export function completionEvents(options: {
  readonly responseId: string
  readonly model: string
  readonly output: readonly ResponseItem[]
  readonly status?: 'completed' | 'incomplete'
  readonly incomplete?: JsonRecord
  readonly usage?: Usage
  readonly includeAdded?: boolean
  readonly includeDone?: boolean
  readonly includeDeltas?: boolean
  readonly itemEvents?: 'both' | 'added-only' | 'done-only'
  readonly terminalEvent?: 'response.completed' | 'response.done'
}): SseEvent[] {
  const events: SseEvent[] = [
    {
      event: 'response.created',
      data: {
        type: 'response.created',
        response: responseObject({
          id: options.responseId,
          model: options.model,
          status: 'in_progress',
          output: [],
        }),
      },
    },
  ]
  const mode = options.itemEvents ?? 'both'
  for (const [index, item] of options.output.entries()) {
    if (mode !== 'done-only') {
      const added: JsonRecord =
        item.type === 'message'
          ? { ...item, status: 'in_progress', content: [] }
          : item.type === 'function_call'
            ? { ...item, arguments: '', status: 'in_progress' }
            : item.type === 'reasoning'
              ? { ...item, summary: [] }
              : item
      events.push({
        event: 'response.output_item.added',
        data: { type: 'response.output_item.added', output_index: index, item: added },
      })
    }
    if (item.type === 'message' && mode !== 'done-only') {
      const text = itemText(item)
      if (text.length > 0) {
        events.push({
          event: 'response.output_text.delta',
          data: {
            type: 'response.output_text.delta',
            output_index: index,
            item_id: item.id,
            content_index: 0,
            delta: text,
          },
        })
      }
      events.push({
        event: 'response.output_text.done',
        data: { type: 'response.output_text.done', output_index: index, item_id: item.id, text },
      })
    }
    if (item.type === 'function_call' && mode !== 'done-only') {
      const rawArgs = item['arguments']
      const args = typeof rawArgs === 'string' ? rawArgs : ''
      events.push({
        event: 'response.function_call_arguments.delta',
        data: {
          type: 'response.function_call_arguments.delta',
          output_index: index,
          item_id: item.id,
          delta: args,
        },
      })
      events.push({
        event: 'response.function_call_arguments.done',
        data: {
          type: 'response.function_call_arguments.done',
          output_index: index,
          item_id: item.id,
          arguments: args,
        },
      })
    }
    if (item.type === 'reasoning' && mode !== 'done-only') {
      const summary = Array.isArray(item['summary']) ? item['summary'] : []
      const text = summary
        .map((part: unknown) =>
          object(part) && typeof part['text'] === 'string' ? part['text'] : '',
        )
        .join('')
      if (text.length > 0) {
        events.push({
          event: 'response.reasoning_summary_text.delta',
          data: {
            type: 'response.reasoning_summary_text.delta',
            output_index: index,
            item_id: item.id,
            summary_index: 0,
            delta: text,
          },
        })
      }
    }
    if (mode !== 'added-only') {
      events.push({
        event: 'response.output_item.done',
        data: { type: 'response.output_item.done', output_index: index, item },
      })
    }
  }
  const terminal =
    options.status === 'incomplete'
      ? 'response.incomplete'
      : (options.terminalEvent ?? 'response.completed')
  events.push({
    event: terminal,
    data: {
      type: terminal,
      response: responseObject({
        id: options.responseId,
        model: options.model,
        status: options.status ?? 'completed',
        output: options.output,
        incomplete: options.incomplete,
        usage: options.usage ?? usage(),
      }),
    },
  })
  return events
}

export function failedEvents(options: {
  readonly responseId: string
  readonly model: string
  readonly code?: string
  readonly message?: string
}): SseEvent[] {
  const error = {
    code: options.code ?? 'server_error',
    message: options.message ?? 'synthetic provider failure',
  }
  return [
    {
      event: 'response.created',
      data: {
        type: 'response.created',
        response: responseObject({
          id: options.responseId,
          model: options.model,
          status: 'in_progress',
          output: [],
        }),
      },
    },
    {
      event: 'response.failed',
      data: {
        type: 'response.failed',
        response: responseObject({
          id: options.responseId,
          model: options.model,
          status: 'failed',
          output: [],
          error,
        }),
      },
    },
  ]
}
