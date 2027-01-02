import assert from 'node:assert/strict'

import { messageText } from '../harness/scripted.ts'

import type { ToolRow } from '../harness/events.ts'
import type { RawMessage } from '../harness/scripted.ts'

import type { Step } from './scenario.ts'

export const WRITES = ['retain', 'memory_edit', 'forget', 'memory_delete'] as const
export const TARGET_DENIED = /target_denied|outside this agent's permissions/iu
export const UNBOUND = /memory_unavailable|no confirmed memory space/iu
export const NO_WRITE =
  /unknown|no (?:such )?(?:tool|method)|not[_ ](?:a function|found|registered|available|allowed|exposed)|unsupported|target_denied|only the root/iu

interface Reference {
  readonly id: string
  readonly revision: string
}

export interface RecordReceipt extends Reference {
  readonly text: string
  readonly actions: readonly string[]
  readonly differentEnvironment?: true
}

export function reference(value: unknown): Reference {
  assert(value && typeof value === 'object' && 'id' in value && 'revision' in value)
  assert(
    typeof value.id === 'string' &&
      value.id &&
      typeof value.revision === 'string' &&
      value.revision,
  )
  return { id: value.id, revision: value.revision }
}

export function localRecall(content: string): RecordReceipt[] {
  // Direct recall is pageable: the receipt is followed by one JSON object per logical record.
  const [header, ...items] = content
    .replaceAll('\n\u21b3', '')
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line))
  assert(
    header && typeof header === 'object' && 'source' in header && header.source === 'local',
    content,
  )
  // oxlint-disable-next-line oxc/no-map-spread -- Project a distinct receipt without mutating the reference or raw row.
  return items.map((item) => {
    const ref = reference(item)
    assert(item && typeof item === 'object' && 'text' in item && typeof item.text === 'string')
    assert(
      'actions' in item &&
        Array.isArray(item.actions) &&
        item.actions.every((action: unknown) => typeof action === 'string'),
    )
    return {
      ...ref,
      text: item.text,
      actions: item.actions,
      ...('differentEnvironment' in item && item.differentEnvironment === true
        ? { differentEnvironment: true }
        : {}),
    }
  })
}

export function memoryBlocks(messages: readonly RawMessage[] = []): string[] {
  return messages
    .filter(({ role }) => role === 'user')
    .flatMap((message) =>
      [...messageText(message).matchAll(/<memories>[^]*?<\/memories>/gu)].map(([block]) => block),
    )
}

export function recall(target?: string, query?: string): Step {
  return {
    tool: 'recall',
    args: { targets: target === undefined ? undefined : [target], query, selector: ['raw'] },
  }
}

export function code(source: string): Step {
  return { tool: 'code_mode', args: { code: source } }
}

export function assertSdk(
  rows: readonly ToolRow[],
  call: { callId: string; tool: string; content: string },
) {
  const matches = rows.filter(({ callId }) => callId === call.callId)
  assert.equal(matches.length, 1, `missing or ambiguous SDK call ${call.callId}`)
  assert.equal(matches[0].tool, call.tool)
  assert.equal(matches[0].status, 'completed')
  assert.equal(matches[0].result, call.content)
}
