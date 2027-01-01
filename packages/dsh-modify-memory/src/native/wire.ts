import { invalidResponse } from '#modify-memory/native/transport'

import type { TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'

type Fields = Record<string, unknown>
type Part =
  | { type: 'input_text' | 'output_text' | 'reasoning_text' | 'summary_text'; text: string }
  | { type: 'input_image'; image_url: string; detail?: 'auto' | 'low' | 'high' }
  | { type: 'refusal'; refusal: string }

export type Item = { id?: string; status?: string } & (
  | {
      type: 'message'
      role: 'assistant' | 'developer' | 'user' | 'system'
      content: string | Part[]
    }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string | Part[] }
  | { type: 'reasoning'; encrypted_content?: string | null; summary: Part[]; content?: Part[] }
  | { type: 'compaction'; encrypted_content: string }
  | { type: 'configuration_update'; reasoning?: Fields; text?: Fields }
)

export function record(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length !== 0
}

export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPart(value: unknown): value is Part {
  if (!record(value)) return false
  switch (value.type) {
    case 'input_text':
    case 'output_text':
    case 'reasoning_text':
    case 'summary_text':
      return typeof value.text === 'string'
    case 'input_image':
      return nonempty(value.image_url)
    case 'refusal':
      return typeof value.refusal === 'string'
    default:
      return false
  }
}

function parts(value: unknown): value is Part[] {
  return Array.isArray(value) && value.every(isPart)
}

/** Validate the vocabulary this client can replay without altering the provider's original item. */
export function isItem(value: unknown): value is Item {
  if (!record(value) || (value.id !== undefined && !nonempty(value.id))) return false
  if (value.status !== undefined && value.status !== 'completed') return false
  switch (value.type) {
    case 'message':
      return (
        (value.role === 'assistant' ||
          value.role === 'user' ||
          value.role === 'developer' ||
          value.role === 'system') &&
        (typeof value.content === 'string' || parts(value.content))
      )
    case 'function_call':
      return nonempty(value.call_id) && nonempty(value.name) && typeof value.arguments === 'string'
    case 'function_call_output':
      return nonempty(value.call_id) && (typeof value.output === 'string' || parts(value.output))
    case 'reasoning':
      return (
        parts(value.summary) &&
        (value.content === undefined || parts(value.content)) &&
        (value.encrypted_content == null || nonempty(value.encrypted_content))
      )
    case 'compaction':
      return nonempty(value.encrypted_content) && value.encrypted_content.trim().length > 0
    case 'configuration_update':
      return (
        (value.reasoning === undefined ||
          (record(value.reasoning) && nonempty(value.reasoning.effort))) &&
        (value.text === undefined || (record(value.text) && record(value.text.format))) &&
        (value.reasoning !== undefined || value.text !== undefined)
      )
    default:
      return false
  }
}

export function isWindow(items: unknown): items is Item[] {
  if (!Array.isArray(items)) return false
  const ids = new Set<string>()
  for (const item of items) {
    if (!isItem(item)) return false
    if (item.id !== undefined) {
      if (ids.has(item.id)) return false
      ids.add(item.id)
    }
  }
  return true
}

export function hasBalancedCalls(items: readonly Item[]): boolean {
  const seen = new Set<string>()
  const pending = new Set<string>()
  for (const item of items) {
    if (item.type === 'function_call') {
      if (seen.has(item.call_id)) return false
      seen.add(item.call_id)
      pending.add(item.call_id)
    } else if (item.type === 'function_call_output' && !pending.delete(item.call_id)) {
      return false
    }
  }
  return pending.size === 0
}

export function toTools(tools: readonly ToolSchema[] | undefined): Fields[] | undefined {
  return tools?.map(({ name, description, parameters }) => ({
    type: 'function',
    name,
    description,
    parameters,
    strict: false,
  }))
}

export function usage(value: unknown): TokenUsage | undefined {
  if (value == null) return undefined
  if (!record(value) || !count(value.input_tokens) || !count(value.output_tokens)) {
    throw invalidResponse('Native Responses reported invalid token usage.')
  }
  const details = record(value.input_tokens_details) ? value.input_tokens_details : undefined
  const cached = details?.cached_tokens
  const written = details?.cache_write_tokens
  if (
    (cached !== undefined && !count(cached)) ||
    (written !== undefined && !count(written)) ||
    (cached ?? 0) + (written ?? 0) > value.input_tokens
  ) {
    throw invalidResponse('Native Responses reported invalid cached tokens.')
  }
  const reasoning = record(value.output_tokens_details)
    ? value.output_tokens_details.reasoning_tokens
    : undefined
  const total = value.input_tokens + value.output_tokens
  return {
    inputTokens: value.input_tokens - (cached ?? 0) - (written ?? 0),
    outputTokens: value.output_tokens,
    ...(cached === undefined ? {} : { cacheReadTokens: cached }),
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
    ...(count(reasoning) && reasoning <= value.output_tokens ? { reasoningTokens: reasoning } : {}),
    ...(count(total) && (value.total_tokens === undefined || value.total_tokens === total)
      ? { totalTokens: total }
      : {}),
  }
}

export function explicitInput(items: readonly Item[]): { input: readonly Item[]; update?: Item } {
  const firstUpdate = items.findIndex((item) => item.type === 'configuration_update')
  if (firstUpdate === -1) return { input: items }
  let reasoning: Fields | undefined
  let text: Fields | undefined
  const input = items.slice(0, firstUpdate)
  for (let i = firstUpdate; i < items.length; i++) {
    const item = items[i]
    if (item === undefined) continue
    if (item.type === 'configuration_update') {
      reasoning = item.reasoning ?? reasoning
      text = item.text ?? text
    } else {
      input.push(item)
    }
  }
  return {
    input,
    update: {
      type: 'configuration_update',
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(text === undefined ? {} : { text }),
    },
  }
}
