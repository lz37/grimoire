import { toolLabel } from '../trace/rows.ts'

import type { ObservedRow } from '../trace/rows.ts'

export interface OverlapInterval {
  readonly callId: string
  readonly tool: string
  readonly startedMs: number | null
  readonly endedMs: number | null
}

export interface OverlapMetrics {
  readonly known: boolean
  readonly pairs: number | null
  readonly maxConcurrent: number | null
  readonly any: boolean | null
  readonly scope: string
  readonly intervals: OverlapInterval[]
  readonly remoteExecution: { readonly known: false; readonly reason: string }
}

// Real overlap comes from one monotonic clock's SDK pending intervals. A
// missing endpoint or malformed interval stays unknown rather than zero.
export function measureOverlap(rows: readonly ObservedRow[]): {
  reason: string | undefined
  overlap: OverlapMetrics
} {
  const intervals: OverlapInterval[] = rows.map((row) => ({
    callId: row.callId,
    tool: toolLabel(row.tool),
    startedMs: typeof row.startedMs === 'number' ? row.startedMs : null,
    endedMs: typeof row.endedMs === 'number' ? row.endedMs : null,
  }))
  const timed = intervals.filter(
    (item): item is OverlapInterval & { startedMs: number; endedMs: number } =>
      item.startedMs !== null && item.endedMs !== null && item.startedMs < item.endedMs,
  )
  const base: Pick<OverlapMetrics, 'scope' | 'intervals' | 'remoteExecution'> = {
    scope: 'SDK pending intervals (tool/call to tool/result), not node-side execution',
    intervals,
    remoteExecution: {
      known: false,
      reason: 'node-side execution timestamps are not in the current receipts',
    },
  }
  if (timed.length !== rows.length) {
    return {
      reason: 'tool start/end times unavailable for overlap accounting',
      overlap: {
        known: false,
        pairs: null,
        maxConcurrent: null,
        any: null,
        ...base,
      },
    }
  }
  let overlapPairs = 0
  const events: { at: number; delta: number }[] = []
  for (const interval of timed) {
    events.push({ at: interval.startedMs, delta: 1 }, { at: interval.endedMs, delta: -1 })
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta)
  let active = 0
  let maxConcurrent = 0
  for (const event of events) {
    // Each start intersects all active intervals; ends at this instant sort first.
    if (event.delta > 0) overlapPairs += active
    active += event.delta
    maxConcurrent = Math.max(maxConcurrent, active)
  }
  return {
    reason: undefined,
    overlap: {
      known: true,
      pairs: overlapPairs,
      maxConcurrent,
      any: overlapPairs > 0,
      ...base,
    },
  }
}
