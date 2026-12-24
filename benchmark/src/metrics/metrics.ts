import { ownPhase } from '../runtime/wire.ts'

import { measureActivity } from './activity.ts'
import { measureBytes } from './bytes.ts'
import { measureOverlap } from './overlap.ts'
import { summarizeDefinitions } from './tool-audit.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

import type { ReceiverCall } from '../review/blame.ts'
import type { RequestReceipt, TurnWire, CallMode } from '../runtime/wire.ts'
import type { ObservedRow } from '../trace/rows.ts'

import type { ArrivalMetrics, ArgumentMetrics, CallOutcomes, RecoveryMetrics } from './activity.ts'
import type { ByteMetrics } from './bytes.ts'
import type { OverlapMetrics } from './overlap.ts'
import type { ReadCounts } from './reads.ts'
import type { DefinitionSummary } from './tool-audit.ts'

export interface RoundTripDetail {
  readonly main: number | null
  readonly subagent: number | null
  readonly title: number | null
  readonly feedback: number | null
  readonly review: number | null
}

export interface CallMetrics extends CallOutcomes {
  readonly planned: number | null
  readonly plannedUnique: number | null
  readonly subagentPlanned: number | null
  readonly feedbackPlanned: number | null
  readonly duplicateProviderIds: number | null
  readonly rows: number
  readonly rowsUnique: number
  readonly duplicateRowIds: number
  readonly dshObserved: number | null
  readonly dshObservedScope: string
  readonly carrierArrived: null
  readonly carrierArrivedReason: string
  readonly missing: number | null
  readonly unmatchedRows: number | null
  readonly firstAttempts: number
  readonly retries: number
  readonly continuations: number
  readonly reads: ReadCounts
  readonly repeated: number
}

export interface ProviderMetrics {
  readonly definitions: DefinitionSummary
  readonly wire: {
    readonly known: boolean
    readonly calls: boolean
    readonly entries: boolean
    readonly surface: boolean
    readonly requests: number | null
    readonly requestLimit: number | null
  }
}

export interface UsageMetrics {
  readonly tokens: number | null
  readonly reason: string
}

export interface TurnMetrics {
  readonly roundTrips: number | null
  readonly roundTripSource: string
  readonly roundTripDetail: RoundTripDetail
  readonly responsesWithMultipleCalls: number | null
  readonly maxCallsPerResponse: number | null
  readonly callMode: CallMode | null
  callModeSatisfied: boolean | null
  readonly calls: CallMetrics
  readonly arguments: ArgumentMetrics
  readonly recovery: RecoveryMetrics
  readonly arrival: ArrivalMetrics
  readonly provider: ProviderMetrics
  readonly overlap: OverlapMetrics
  readonly bytes: ByteMetrics
  readonly usage: UsageMetrics
  readonly unknowns: string[]
}

function consistentCallReceipts(
  entries: readonly RequestReceipt[],
  byRequest: ReadonlyMap<number, readonly ProviderCall[]>,
) {
  const seen = new Set<number>()
  let withCalls = 0
  for (const { index, toolCalls } of entries) {
    if (index === undefined || !Number.isSafeInteger(index) || index < 0 || seen.has(index))
      return false
    seen.add(index)
    if (toolCalls !== (byRequest.get(index)?.length ?? 0)) return false
    if ((toolCalls ?? 0) > 0) withCalls++
  }
  return withCalls === byRequest.size
}

// Runner-side accounting only. Counts model round trips separately from tool
// executions, keeps intervals in one monotonic clock so real overlap is
// visible, and leaves unsupported dimensions explicitly unknown (never zero).
export function measureTurn(input: {
  readonly rows: readonly ObservedRow[]
  readonly wire?: TurnWire | null
  readonly phase?: 'solve' | 'review'
  readonly callMode?: CallMode
  readonly tokens?: number | null
  readonly mode?: string
  readonly receiver?: readonly ReceiverCall[]
}): TurnMetrics {
  const { rows, wire, callMode } = input
  const unknowns: string[] = []
  const unknown = (reason: string) => {
    unknowns.push(reason)
    return null
  }

  const phase = input.phase ?? 'solve'
  const attributionUnknown = wire?.attributionUnknown === true
  const entries = attributionUnknown
    ? undefined
    : wire?.entries?.filter((item) => ownPhase(item, phase))
  let main: number | null = null
  let subagent: number | null = null
  let title: number | null = null
  let feedback: number | null = null
  let review: number | null = null
  let roundTrips: number | null = null
  let roundTripSource = 'provider-requests'
  if (attributionUnknown) {
    roundTripSource = 'unknown'
    unknown('request delegation attribution unknown; main/subagent request counts unavailable')
  } else if (wire?.entries !== undefined && entries !== undefined) {
    subagent = wire.entries.filter((entry) => entry.delegated === true).length
    feedback = wire.entries.filter((entry) => !entry.delegated && entry.phase === 'feedback').length
    review = wire.entries.filter((entry) => !entry.delegated && entry.phase === 'review').length
    main = wire.entries.filter(
      (entry) =>
        !entry.delegated &&
        entry.kind !== 'title' &&
        entry.phase !== 'review' &&
        entry.phase !== 'feedback',
    ).length
    roundTrips = entries.length
    if (typeof wire?.titles === 'number') title = wire.titles
    else unknown('title requests were not reported separately')
  } else if (typeof wire?.requests === 'number') {
    roundTrips = wire.requests
    roundTripSource = 'wire.requests'
    unknown('provider request entries unavailable; subagent/title/feedback breakdown unknown')
  } else {
    unknown('provider request receipts unavailable')
  }

  const allProviderCalls = wire?.calls ?? null
  const providerCalls =
    allProviderCalls === null || attributionUnknown
      ? null
      : allProviderCalls.filter((item) => ownPhase(item, phase))
  const subagentPlanned =
    allProviderCalls === null || attributionUnknown
      ? null
      : allProviderCalls.filter((call) => call.delegated === true).length
  const feedbackPlanned =
    allProviderCalls === null || attributionUnknown
      ? null
      : allProviderCalls.filter((call) => call.phase === 'feedback').length
  const byRequest = new Map<number, ProviderCall[]>()
  if (providerCalls !== null) {
    for (const call of providerCalls) {
      const list = byRequest.get(call.request) ?? []
      list.push(call)
      byRequest.set(call.request, list)
    }
  }
  const responseCallReason = attributionUnknown
    ? 'request delegation attribution unknown; response call counts unavailable'
    : 'provider call receipts unavailable'
  const responsesWithMultipleCalls =
    providerCalls === null
      ? unknown(responseCallReason)
      : [...byRequest.values()].filter((list) => list.length > 1).length
  const maxCallsPerResponse =
    providerCalls === null
      ? unknown(responseCallReason)
      : byRequest.size === 0
        ? 0
        : Math.max(...[...byRequest.values()].map((list) => list.length))

  const plannedIds = new Map<string, number>()
  for (const call of providerCalls ?? [])
    plannedIds.set(call.callId, (plannedIds.get(call.callId) ?? 0) + 1)
  const allPlannedIds = new Map<string, number>()
  for (const call of allProviderCalls ?? [])
    allPlannedIds.set(call.callId, (allPlannedIds.get(call.callId) ?? 0) + 1)
  const rowIds = new Map<string, number>()
  for (const row of rows) rowIds.set(row.callId, (rowIds.get(row.callId) ?? 0) + 1)
  const duplicateProviderIds = [...allPlannedIds.values()].filter((count) => count > 1).length
  const duplicateRowIds = [...rowIds.values()].filter((count) => count > 1).length
  const expectedTools = new Map(providerCalls?.map((call) => [call.callId, call.tool]))
  const matches = (row: ObservedRow) =>
    expectedTools.get(row.callId) === row.tool &&
    rowIds.get(row.callId) === 1 &&
    allPlannedIds.get(row.callId) === 1
  const matchedRows = rows.filter(matches).length
  const callLedgerReason = attributionUnknown
    ? 'request delegation attribution unknown; calls cannot be attributed to the main agent'
    : 'provider call receipts unavailable'
  const missing = providerCalls === null ? unknown(callLedgerReason) : plannedIds.size - matchedRows
  const unmatchedRows =
    providerCalls === null ? unknown(callLedgerReason) : rows.length - matchedRows

  const activity = measureActivity({
    rows,
    wire,
    phase,
    receiver: input.receiver,
  })
  const calls = {
    planned: providerCalls === null ? null : providerCalls.length,
    plannedUnique: providerCalls === null ? null : plannedIds.size,
    subagentPlanned,
    feedbackPlanned,
    duplicateProviderIds: providerCalls === null ? null : duplicateProviderIds,
    rows: rows.length,
    rowsUnique: rowIds.size,
    duplicateRowIds,
    dshObserved: providerCalls === null ? null : matchedRows,
    dshObservedScope: 'dsh tool/result rows matching provider call IDs; not node or server arrival',
    carrierArrived: null,
    carrierArrivedReason:
      'node/server-side arrival receipts are not part of the current benchmark receipts',
    missing,
    unmatchedRows,
    succeeded: activity.outcomes.succeeded,
    errors: activity.outcomes.errors,
    refused: activity.outcomes.refused,
    cancelled: activity.outcomes.cancelled,
    pending: activity.outcomes.pending,
    unknown: activity.outcomes.unknown,
    firstAttempts: activity.firstAttempts,
    retries: activity.retries,
    continuations: activity.continuations,
    reads: activity.reads,
    repeated: activity.repeated,
  }
  unknowns.push('carrier arrival receipts unavailable; dsh-observed only')

  const { overlap, reason: overlapReason } = measureOverlap(rows)
  if (overlapReason) unknown(overlapReason)
  const { bytes, reason: bytesReason } = measureBytes(entries, attributionUnknown)
  if (bytesReason) unknown(bytesReason)

  const tokens = input.tokens ?? null
  const usage = {
    tokens,
    reason:
      tokens !== null
        ? ''
        : input.mode === 'live'
          ? 'provider returned no usage'
          : 'scripted provider emits no usage',
  }
  if (tokens === null) unknowns.push(usage.reason)

  let callModeSatisfied: boolean | null = null
  if (callMode !== undefined) {
    const receiptsConsistent =
      entries === undefined
        ? null
        : (wire?.requests === undefined || wire.requests === entries.length) &&
          consistentCallReceipts(entries, byRequest)
    if (
      providerCalls === null ||
      responsesWithMultipleCalls === null ||
      duplicateProviderIds === null ||
      missing === null ||
      unmatchedRows === null ||
      receiptsConsistent === null
    )
      callModeSatisfied = null
    else {
      const clean =
        receiptsConsistent &&
        providerCalls.length > 0 &&
        activity.outcomes.unknown === 0 &&
        activity.outcomes.pending === 0 &&
        duplicateProviderIds === 0 &&
        duplicateRowIds === 0 &&
        missing === 0 &&
        unmatchedRows === 0 &&
        subagentPlanned === 0 &&
        feedbackPlanned === 0 &&
        subagent === 0 &&
        feedback === 0 &&
        review === 0
      if (callMode === 'multi') {
        const multiRequest = [...byRequest.entries()].find(([, list]) => list.length > 1)?.[0]
        const dependent =
          multiRequest !== undefined && providerCalls.some((call) => call.request > multiRequest)
        callModeSatisfied = clean && responsesWithMultipleCalls > 0 && dependent
      } else {
        callModeSatisfied = clean && responsesWithMultipleCalls === 0
      }
    }
    if (callModeSatisfied === null) unknown('call mode could not be verified')
  }

  const provider = {
    definitions: summarizeDefinitions(wire?.surface, wire?.tools),
    wire: {
      known: wire !== undefined && wire !== null,
      calls: wire?.calls !== undefined,
      entries: wire?.entries !== undefined,
      surface: wire?.surface !== undefined,
      requests: typeof wire?.requests === 'number' ? wire.requests : null,
      requestLimit: typeof wire?.requestLimit === 'number' ? wire.requestLimit : null,
    },
  }

  return {
    roundTrips,
    roundTripSource,
    roundTripDetail: {
      main,
      subagent,
      title,
      feedback,
      review,
    },
    responsesWithMultipleCalls,
    maxCallsPerResponse,
    callMode: callMode ?? null,
    callModeSatisfied,
    calls,
    arguments: activity.arguments,
    recovery: activity.recovery,
    arrival: activity.arrival,
    provider,
    overlap,
    bytes,
    usage,
    unknowns,
  }
}
