import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'

import type { Context } from '@deepseek-ai/cordis'
import type { CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

import type { Method } from '#modify-memory/policy'

export interface BeforeCompact {
  readonly session: Session
  /** Original messages, including the portable prefix behind an opaque native window. */
  readonly messages: readonly RequestMessage[]
  readonly method: Exclude<Method, 'auto'>
  readonly trigger: CompactionTrigger | 'manual' | 'region' | 'maintenance' | 'automatic'
  readonly signal: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Inspect the selected history before dispatch or replacement. Reject to veto the operation. */
    'modify-memory/before-compact'(event: BeforeCompact): Promise<void> | void
  }
}

export async function beforeCompact(ctx: Context, event: BeforeCompact): Promise<void> {
  event.signal.throwIfAborted()
  try {
    // Run every listener: no plugin can accidentally skip a later policy check by returning a value.
    await ctx.parallel('modify-memory/before-compact', event)
  } catch (cause) {
    event.signal.throwIfAborted()
    if (event.trigger !== 'manual') throw cause
    throw new ManualCompactionError(
      'changed',
      'History was not approved for compaction. Refresh the session context and retry.',
      { cause },
    )
  }
  event.signal.throwIfAborted()
}
