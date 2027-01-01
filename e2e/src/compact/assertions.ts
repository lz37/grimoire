import { inputItems, itemIds, itemText, itemsOfType } from './protocol.ts'

import type {
  CompactionItem,
  ConfigurationUpdateItem,
  FunctionCallItem,
  FunctionCallOutputItem,
  JsonRecord,
  MessageItem,
  ResponseItem,
} from './protocol.ts'
import type { CapturedRequest, ProviderHandler, Reply } from './provider.ts'

export type Check = readonly [ok: boolean, detail: string]

export function compactItems(request: CapturedRequest): CompactionItem[] {
  return itemsOfType<CompactionItem>(request.body, 'compaction')
}

export function configUpdates(request: CapturedRequest): ConfigurationUpdateItem[] {
  return itemsOfType<ConfigurationUpdateItem>(request.body, 'configuration_update')
}

export function functionCalls(request: CapturedRequest): FunctionCallItem[] {
  return itemsOfType<FunctionCallItem>(request.body, 'function_call')
}

export function functionOutputs(request: CapturedRequest): FunctionCallOutputItem[] {
  return itemsOfType<FunctionCallOutputItem>(request.body, 'function_call_output')
}

export function messageItems(request: CapturedRequest): MessageItem[] {
  return itemsOfType<MessageItem>(request.body, 'message')
}

/**
 * Count explicit item ids and tool-call pair keys in one request's input.
 * Role-only messages from pi-ai carry no id and do not participate.
 */
export function idCounts(request: CapturedRequest): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of inputItems(request.body)) {
    const keys: string[] = []
    if (typeof item.id === 'string' && item.id.length > 0) keys.push(item.id)
    if (item.type === 'function_call' && typeof item['call_id'] === 'string')
      keys.push(`call:${item['call_id']}`)
    if (item.type === 'function_call_output' && typeof item['call_id'] === 'string')
      keys.push(`out:${item['call_id']}`)
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

export function duplicateIds(request: CapturedRequest): string[] {
  return [...idCounts(request)].filter(([, count]) => count > 1).map(([id]) => id)
}

export function orderedIds(request: CapturedRequest): string[] {
  return itemIds(request.body).filter((id) => id.length > 0)
}

/** True when `expected` appears in `actual` in order (not necessarily contiguously). */
export function hasOrderedSubsequence(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  let cursor = 0
  for (const value of actual) {
    if (cursor < expected.length && value === expected[cursor]) cursor += 1
  }
  return cursor === expected.length
}

/** Indexes of the expected ordered values, or undefined when any is missing/out of order. */
export function orderedPositions(
  actual: readonly string[],
  expected: readonly string[],
): number[] | undefined {
  const positions: number[] = []
  let cursor = 0
  for (let index = 0; index < actual.length; index += 1) {
    if (cursor < expected.length && actual[index] === expected[cursor]) {
      positions.push(index)
      cursor += 1
    }
  }
  return cursor === expected.length ? positions : undefined
}

/** Visible input text (all item text) excludes opaque compaction payloads. */
export function visibleInputText(request: CapturedRequest): string {
  return JSON.stringify(
    inputItems(request.body)
      .filter((item) => item.type !== 'compaction')
      .map((item) => {
        const visible: JsonRecord = Object.assign({}, item)
        if (item.type === 'reasoning') visible['encrypted_content'] = undefined
        return visible
      }),
  )
}

export function containsMarker(body: JsonRecord, marker: string): boolean {
  const visible = inputItems(body)
    .filter((item) => item.type !== 'compaction')
    .map((item) => {
      const copy: JsonRecord = Object.assign({}, item)
      copy['encrypted_content'] = undefined
      return copy
    })
  return JSON.stringify({ input: visible }).includes(marker)
}

export function requestContainsText(request: CapturedRequest, text: string): boolean {
  return visibleInputText(request).includes(text)
}

/** The ordered non-system item ids used to compare a full window. */
export function windowIds(request: CapturedRequest): string[] {
  return orderedIds(request)
}

export function itemSummary(request: CapturedRequest): string {
  return inputItems(request.body)
    .map((item) => {
      const id = item.id ?? ''
      const call = typeof item['call_id'] === 'string' ? `:${item['call_id']}` : ''
      return `${item.type}:${id}${call}`
    })
    .join(' > ')
}

export function lastAssistantText(request: CapturedRequest): string {
  return messageItems(request)
    .filter((item) => item.role === 'assistant')
    .map((item) => itemText(item))
    .join('\n')
}

export function firstCompactionText(items: readonly ResponseItem[]): string | undefined {
  const item = items.find((candidate) => candidate.type === 'compaction')
  const value = item?.['encrypted_content']
  return typeof value === 'string' ? value : undefined
}

/** Find a request whose last user message contains the supplied marker. */
export function requestWithUserText(
  requests: readonly CapturedRequest[],
  text: string,
  options: { readonly endpoint?: 'responses' | 'compact' | 'codex'; readonly after?: number } = {},
): CapturedRequest | undefined {
  const start = options.after ?? 0
  return requests.slice(start).find((request) => {
    if (options.endpoint !== undefined && request.endpoint !== options.endpoint) return false
    const users = itemsOfType<MessageItem>(request.body, 'message').filter(
      (item) => item.role === 'user',
    )
    return users.some((item) => itemText(item).includes(text))
  })
}

export function check(condition: boolean, detail: string): Check {
  return [condition, detail]
}

export function checkIncludes(haystack: string, needle: string, detail: string): Check {
  return [haystack.includes(needle), `${detail} (missing ${JSON.stringify(needle)})`]
}

export function checkAbsent(body: JsonRecord, marker: string, detail: string): Check {
  return [!containsMarker(body, marker), `${detail} (old prefix marker still visible)`]
}

/** Standard handler adapter allowing a scenario to inspect previous requests. */
export function handlerOf(
  fn: (request: CapturedRequest, requests: readonly CapturedRequest[]) => Reply | Promise<Reply>,
): ProviderHandler {
  return fn
}

export function isItemId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
