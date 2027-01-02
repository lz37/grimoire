import {
  estimateMessage,
  estimateToolsTokens,
  ROLE_OVERHEAD,
} from '@deepseek-ai/dsh-token-meter/estimate'

import { sameRoute } from '#modify-memory/native/config'

import type { Message } from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'

import type { Route } from '#modify-memory/native/config'
import type { Plan, WindowInspection } from '#modify-memory/native/history'
import type { Item } from '#modify-memory/native/wire'

function retainedTokens(items: readonly Item[]): number | undefined {
  let bytes = 0
  for (const item of items) {
    let parts: Extract<Item, { type: 'message' }>['content']
    switch (item.type) {
      case 'message':
        parts = item.content
        break
      case 'function_call_output':
        parts = item.output
        break
      case 'function_call':
        bytes += Buffer.byteLength(item.name) + Buffer.byteLength(item.arguments)
        continue
      case 'configuration_update':
        bytes += Buffer.byteLength(JSON.stringify(item))
        continue
      case 'compaction':
      case 'reasoning':
        // Standalone provider output usage is our estimate for the opaque state;
        // ciphertext length does not attest how many context tokens it expands to.
        continue
    }
    if (typeof parts === 'string') {
      bytes += Buffer.byteLength(parts)
      continue
    }
    for (const part of parts) {
      if (part.type === 'input_image') return undefined
      bytes += Buffer.byteLength(part.type === 'refusal' ? part.refusal : part.text)
    }
  }
  return items.length * ROLE_OVERHEAD + Math.ceil(bytes / 4)
}

/** Price the returned window, not the still-intact portable history or ciphertext bytes. */
export function checkpointTokens(
  items: readonly Item[],
  outputTokens: number,
  first: Message | undefined,
  toolTokens: number,
): number | undefined {
  if (outputTokens === 0) return undefined
  const retained = retainedTokens(items)
  if (retained === undefined) return undefined
  const head = first?.role === 'system' ? estimateMessage(first) : 0
  return outputTokens + retained + head + toolTokens
}

export function inspectBudget(
  plan: Plan,
  messages: readonly Message[],
  route: Route,
  header: EpochHeader | undefined,
): WindowInspection {
  if (plan.base === undefined) return { pinned: false }
  let suffix = 0
  for (let index = messages.length - 1; index >= plan.prefix; index--) {
    const message = messages[index]
    if (message === undefined) continue
    const reply = index <= plan.portableThrough ? undefined : plan.replies.get(message.id)
    if (
      reply !== undefined &&
      'replayTokens' in reply &&
      reply.replayTokens !== undefined &&
      reply.projectionRevision === plan.projectionRevision &&
      sameRoute(reply.route, route)
    ) {
      return { pinned: true, tokens: reply.replayTokens + suffix }
    }
    suffix += estimateMessage(message)
  }
  if (plan.outputTokens === undefined) return { pinned: true }
  const tokens = checkpointTokens(
    plan.base,
    plan.outputTokens,
    messages[0],
    estimateToolsTokens(header),
  )
  return tokens === undefined ? { pinned: true } : { pinned: true, tokens: tokens + suffix }
}
