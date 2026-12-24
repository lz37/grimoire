import type { ProviderCall } from 'e2e/harness/arguments'
import type { ProviderSurface, ToolAudit } from 'e2e/harness/events'

import type { ResponseReceipt } from './model.ts'

export interface RequestReceipt {
  readonly response?: ResponseReceipt
  readonly index?: number
  readonly kind?: string
  readonly delegated?: boolean
  readonly phase?: string
  readonly maxTokens?: number
  readonly priorAssistant?: boolean
  readonly feedbackVisible?: boolean
  readonly tools?: number
  readonly messageCount?: number
  readonly toolCalls?: number
  readonly totalBytes?: number
  readonly toolBytes?: number
  readonly messageBytes?: number
  readonly appendedBytes?: number
  readonly appendedCount?: number
  readonly firstResultBytes?: number
  readonly firstResultCount?: number
  readonly historyResultBytes?: number
  readonly historyResultCount?: number
  readonly historyBytes?: number
  readonly dedupKey?: string
}

export interface TurnWire {
  readonly error?: string
  readonly requests?: number
  readonly requestLimit?: number
  readonly titles?: number | null
  readonly calls?: readonly ProviderCall[]
  readonly entries?: readonly RequestReceipt[]
  readonly surface?: readonly ProviderSurface[]
  readonly tools?: ToolAudit
  readonly attributionUnknown?: boolean
}

export type CallMode = 'serial' | 'multi'

export function ownPhase(
  item: { delegated?: boolean; phase?: string; kind?: string },
  phase: 'solve' | 'review',
) {
  return (
    item.kind !== 'title' && !item.delegated && (item.phase === undefined || item.phase === phase)
  )
}
