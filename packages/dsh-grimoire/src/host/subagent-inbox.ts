import { isDeepStrictEqual } from 'node:util'

import type { InboxTarget } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

type Splice = SessionEvent<'agent/inbox/spliced'>['data']

function plainHuman(message: UserMessage): boolean {
  return (
    message.role === 'user' &&
    typeof message.id === 'string' &&
    Object.keys(message).length === 4 &&
    message.source.kind === 'user' &&
    Object.keys(message.source).length === 1 &&
    message.content.every(
      (block) =>
        block.type === 'text' && typeof block.text === 'string' && Object.keys(block).length === 2,
    )
  )
}

export interface InboxProvenance {
  splice(event: Splice): boolean
  delivered(message: UserMessage): boolean
  settled(): boolean
}

/** Raw native seeds carry both inbox splices and the delivered transcript. */
export function inboxProvenance(): InboxProvenance {
  const queues: Record<InboxTarget, UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  const claimed = new Map<UserMessage['id'], UserMessage>()

  return {
    splice(event: Splice): boolean {
      const { target, start, inserted, removedCount, outcome } = event
      if (
        (target !== 'next-turn' && target !== 'next-step') ||
        outcome !== undefined ||
        Object.keys(event).length !== (removedCount === undefined ? 3 : 4)
      )
        return false
      const queue = queues[target]
      if (removedCount === undefined) {
        if (start !== queue.length || inserted.length === 0 || !inserted.every(plainHuman)) {
          return false
        }
        queue.push(...inserted)
        return true
      }
      // A driver claim consumes all steering or one queued turn input. Edits,
      // replacements, and cancellations can leave undeclared text in the seed.
      if (
        start !== 0 ||
        inserted.length !== 0 ||
        removedCount <= 0 ||
        removedCount > queue.length ||
        removedCount !== (target === 'next-turn' ? 1 : queue.length)
      )
        return false
      if (target === 'next-turn') {
        const message = queue.shift()
        if (message === undefined || claimed.has(message.id)) return false
        claimed.set(message.id, message)
      } else {
        for (const message of queue) {
          if (claimed.has(message.id)) return false
          claimed.set(message.id, message)
        }
        queue.length = 0
      }
      return true
    },
    delivered(message: UserMessage): boolean {
      const original = claimed.get(message.id)
      if (original === undefined) return true
      if (!isDeepStrictEqual(original, message)) return false
      claimed.delete(message.id)
      return true
    },
    settled(): boolean {
      // Even an ordinary human message queued for a later step must not carry
      // over; a claim can precede the active step/start that the fork excludes.
      return (
        claimed.size === 0 && queues['next-turn'].length === 0 && queues['next-step'].length === 0
      )
    },
  }
}
