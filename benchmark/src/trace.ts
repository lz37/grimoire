import { isDeepStrictEqual } from 'node:util'

import { object, toolArguments } from 'e2e/harness/arguments'
import { valueOf } from 'e2e/harness/events'
import { publicTool } from 'e2e/harness/surface'

import { fields, valid } from './blame.ts'

import type { ProviderCall, Shape } from 'e2e/harness/arguments'
import type { ToolRow } from 'e2e/harness/events'

import type { ReceiverCall } from './blame.ts'
import type { SdkEvidence } from './inference.ts'
import type { ResponseReceipt } from './model.ts'

export interface ObservedRow extends ToolRow {
  /** Local evidence stores the decision and shapes, never a second copy of tool data. */
  observation?: {
    outcome: ReturnType<typeof classify>
    shapes: ReturnType<typeof toolArguments>
    validReport: boolean
    operation?: number
    resultBytes: number
    diagnostic?: ReturnType<typeof toolDiagnostic>
  }
  elapsedMs?: number | null
  startedMs?: number | null
  endedMs?: number | null
  isError?: boolean
  ambiguous?: boolean
}

export function outcome(row: ObservedRow) {
  return row.observation?.outcome ?? classify(row)
}

function classify(row: ObservedRow) {
  if (row.ambiguous) return 'unknown'
  if (row.status === 'pending') return 'pending'
  const text = row.result.trimStart()
  if (/^upstream_error\b/u.test(text)) return 'upstream_error'
  if (
    /^(?:target_denied|target_required|target_invalid|bad_frame|cancelled|permission_denied|path_invalid):/u.test(
      text,
    )
  )
    return 'refused'
  if (/^(?:timeout|mcp_unavailable|node_offline|connection_closed):/u.test(text)) return 'error'
  if (row.isError || (text.startsWith('{') && valueOf(row)?.isError === true)) return 'isError'
  if (row.status !== 'completed') return 'error'
  if (row.tool === 'shell' && /^\[exit (?!0\])[-+]?\d+\]/u.test(text)) return 'nonzero_exit'
  return 'ok'
}

const codes = new Set([
  'bad_frame',
  'cancelled',
  'connection_closed',
  'edit_ambiguous',
  'edit_no_match',
  'gone',
  'lsp_unavailable',
  'mcp_unavailable',
  'node_offline',
  'node_unknown',
  'overloaded',
  'path_invalid',
  'permission_denied',
  'precondition_failed',
  'result_too_large',
  'shell_unavailable',
  'target_denied',
  'target_invalid',
  'target_required',
  'timeout',
  'upstream_error',
  'ws_unknown',
])
const missingFields = new Set([
  'target',
  'server',
  'tool',
  'arguments',
  'timeout',
  'name',
  'path',
  'line',
  'column',
  'text',
  'content',
  'command',
  'workdir',
  'old_string',
  'new_string',
  'pattern',
  'selector',
])

// Do not copy an error string or infer missing fields from an argument shape alone.
export function toolDiagnostic(row: ToolRow) {
  const text = row.result.trimStart()
  if (row.tool === 'shell') {
    const header = /^\[exit ([-+]?\d+)\](?:\r?\n|$)/u.exec(text)
    if (header) {
      const exitCode = Number(header[1])
      return exitCode !== 0 && Number.isSafeInteger(exitCode) ? { exitCode } : undefined
    }
  }
  const prefix = 'Error: invalid arguments: '
  if (row.status === 'error' && text.startsWith(prefix)) {
    const missing: string[] = []
    for (const part of text.slice(prefix.length).split('; ')) {
      const key = /^missing required property "([a-z_]+)"$/u.exec(part)?.[1]
      if (key && missingFields.has(key) && !missing.includes(key)) missing.push(key)
    }
    return { code: 'invalid_arguments', ...(missing.length ? { missing } : {}) }
  }
  const code = /^([a-z_]+):/u.exec(text)?.[1]
  return code && codes.has(code) ? { code } : undefined
}

export function isFeedback(row: ToolRow) {
  return (
    row.tool === 'mcp_tool_call' &&
    object(row.input) &&
    row.input.server === 'blame' &&
    row.input.tool === 'blame'
  )
}

function unique<T>(items: readonly T[], key: (item: T) => string | undefined) {
  const index = new Map<string, T | null>()
  for (const item of items) {
    const id = key(item)
    if (id) index.set(id, index.has(id) ? null : item)
  }
  return index
}

function receipt(row: ToolRow) {
  if (!isFeedback(row)) return undefined
  // An upstream rejection can repeat the same message in structured details.
  const ids = new Set(
    Array.from(row.result.matchAll(/\breceipt=([\da-f-]{36})\b/gu), (match) => match[1]),
  )
  return ids.size === 1 ? ids.values().next().value : undefined
}

function attribution(
  provider: ProviderCall | null,
  input: Shape,
  args: Shape | null,
  receiver: ReceiverCall | null,
) {
  if (!provider) return 'unknown'
  if (!isDeepStrictEqual(provider.input, input) || !isDeepStrictEqual(provider.arguments, args))
    return 'provider-to-dsh'
  if (!receiver || !args) return 'unknown'
  if (args.state === 'missing' && receiver.arguments.state === 'empty') return 'omitted-to-empty'
  return isDeepStrictEqual(args, receiver.arguments) ? 'same-shape' : 'dsh-to-receiver'
}

// The caller owns a single run/task/variant/turn. No inference across turns,
// by wall clock, arrival order, field similarity, or equality of unlike IDs.
export function traceCalls(
  rows: readonly ObservedRow[],
  provider: readonly ProviderCall[] = [],
  receiver?: readonly ReceiverCall[],
) {
  const calls = unique(rows, (r) => r.callId)
  const model = unique(provider, (p) => p.callId)
  const returned = unique(rows, receipt)
  const accepted = unique(receiver ?? [], (r) => r.receipt)
  return rows.map((row) => {
    const { callId, tool } = row
    const unambiguous = !row.ambiguous && calls.get(callId) === row
    const candidate = model.get(callId)
    const raw = unambiguous && candidate?.tool === tool && !candidate.delegated ? candidate : null
    const key = receipt(row)
    const upstream =
      unambiguous && key && returned.get(key) === row ? (accepted.get(key) ?? null) : null
    const result = unambiguous ? outcome(row) : 'unknown'
    const dsh = row.observation?.shapes ?? toolArguments(tool, row.input)
    const report =
      isFeedback(row) &&
      (row.observation?.validReport ?? (object(row.input) && valid(row.input.arguments)))
    // Pre-instrumentation artifacts have the old server's unique success
    // response but no receiver trace. A new, empty trace is NOT legacy evidence.
    const delivered =
      result === 'ok' &&
      report &&
      (receiver === undefined
        ? row.result.trim() === 'BLAME_OK'
        : upstream?.result === 'BLAME_OK' &&
          row.result.trim() === `BLAME_OK receipt=${upstream.receipt}` &&
          Object.keys(upstream.arguments.fields).length === fields.length &&
          fields.every((name) => upstream.arguments.fields[name] === 'string'))
    return {
      callId,
      tool,
      result,
      diagnostic: confirmedFailure(result)
        ? (row.observation?.diagnostic ?? toolDiagnostic(row))
        : undefined,
      elapsedMs: row.elapsedMs ?? null,
      provider: raw,
      dsh,
      receiver: upstream,
      attribution: attribution(raw, dsh.input, dsh.arguments, upstream),
      delivered,
    }
  })
}

export interface RequestReceipt {
  readonly response?: ResponseReceipt
  readonly index?: number
  readonly kind?: string
  readonly delegated?: boolean
  readonly phase?: string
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
  readonly titles?: number | null
  readonly calls?: readonly ProviderCall[]
  readonly entries?: readonly RequestReceipt[]
  readonly attributionUnknown?: boolean
}

export type CallMode = 'serial' | 'multi'

function ownPhase(
  item: { delegated?: boolean; phase?: string; kind?: string },
  phase: 'solve' | 'review',
) {
  return (
    item.kind !== 'title' && !item.delegated && (item.phase === undefined || item.phase === phase)
  )
}

// Distinguish a missing commit from a missing dispatch only for instrumented turns.
// A duplicate ID or a conflicting tool name cannot establish either boundary.
export function callGaps(
  rows: readonly ObservedRow[],
  wire: TurnWire | undefined,
  phase: 'solve' | 'review',
  sdk?: SdkEvidence,
) {
  if (wire?.attributionUnknown || !wire?.calls) return null
  const planned = unique(wire.calls, (call) => call.callId)
  const observed = unique(rows, (row) => row.callId)
  const committed = sdk && unique(sdk.committed, (call) => call.callId)
  const gaps = []
  for (const call of wire.calls) {
    if (!ownPhase(call, phase)) continue
    const id = call.callId
    const row = observed.get(id)
    const message = committed?.get(id)
    const tool = publicTool(call.tool)
    let boundary: string
    if (
      !id ||
      planned.get(id) !== call ||
      row === null ||
      row?.ambiguous ||
      (row && row.tool !== call.tool) ||
      message === null ||
      (message && message.tool !== tool)
    )
      boundary = 'ambiguous'
    else if (!row)
      boundary = !committed
        ? 'provider-to-sdk'
        : !message
          ? 'provider-to-assistant'
          : 'assistant-to-tool-call'
    else if (row.status === 'pending') boundary = 'tool-call-to-result'
    else continue
    gaps.push({ request: call.request, tool, boundary })
  }
  return gaps
}

function sumField(entries: readonly RequestReceipt[], key: keyof RequestReceipt): number | null {
  let total = 0
  for (const entry of entries) {
    const value = entry[key]
    if (typeof value !== 'number') return null
    total += value
  }
  return total
}

function canonicalArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalArgs).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalArgs(record[key])}`)
    .join(',')}}`
}

export function semanticKey(row: ObservedRow): string {
  if (row.observation?.operation !== undefined) return 'operation:' + row.observation.operation
  return JSON.stringify([row.tool, canonicalArgs(row.input)])
}

function confirmedFailure(result: string) {
  return result !== 'ok' && result !== 'pending' && result !== 'unknown'
}

function responseIndex(
  row: ObservedRow,
  calls: Map<string, ProviderCall | null> | null,
  index: number,
) {
  if (calls === null) return index // Older SDK-only traces have no response ledger.
  const call = calls.get(row.callId)
  return call &&
    !call.delegated &&
    call.tool === row.tool &&
    Number.isSafeInteger(call.request) &&
    call.request >= 0
    ? call.request
    : null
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
    if (toolCalls > 0) withCalls++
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
}) {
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

  let succeeded = 0
  let errors = 0
  let refused = 0
  let cancelled = 0
  let pending = 0
  let unknownRows = 0
  let retries = 0
  const failuresByKey = new Map<string, number>()
  const requests =
    allProviderCalls === null ? null : unique(allProviderCalls, (call) => call.callId)
  for (const [index, row] of rows.entries()) {
    const result = outcome(row)
    if (result === 'ok') succeeded++
    else if (result === 'pending') pending++
    else if (result === 'unknown') unknownRows++
    else if (result === 'refused') {
      if (row.result.trimStart().startsWith('cancelled:')) cancelled++
      else refused++
    } else errors++
    if (result === 'pending' || result === 'unknown' || (result === 'ok' && !failuresByKey.size))
      continue
    const response = responseIndex(row, requests, index)
    if (response === null) continue
    const key = semanticKey(row)
    const prior = failuresByKey.get(key)
    // Two calls in one response cannot have observed each other's outcomes.
    if (prior !== undefined && prior < response) {
      retries++
      if (result === 'ok') failuresByKey.delete(key)
    }
    if (result !== 'ok') failuresByKey.set(key, response)
  }
  const continuations = rows.filter((row) => row.tool === 'result_read').length
  unknowns.push('carrier arrival receipts unavailable; dsh-observed only')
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
    succeeded,
    errors,
    refused,
    cancelled,
    pending,
    unknown: unknownRows,
    firstAttempts: rows.length - retries,
    retries,
    continuations,
  }

  const intervals = rows.map((row) => ({
    callId: row.callId,
    tool: publicTool(row.tool),
    startedMs: typeof row.startedMs === 'number' ? row.startedMs : null,
    endedMs: typeof row.endedMs === 'number' ? row.endedMs : null,
  }))
  const timed = intervals.filter(
    (item): item is { callId: string; tool: string; startedMs: number; endedMs: number } =>
      item.startedMs !== null && item.endedMs !== null && item.startedMs < item.endedMs,
  )
  let overlapPairs: number | null = null
  let maxConcurrent: number | null = null
  let anyOverlap: boolean | null = null
  if (timed.length !== rows.length) {
    unknown('tool start/end times unavailable for overlap accounting')
  } else {
    overlapPairs = 0
    const events: { at: number; delta: number }[] = []
    for (const interval of timed) {
      events.push({ at: interval.startedMs, delta: 1 }, { at: interval.endedMs, delta: -1 })
    }
    events.sort((a, b) => a.at - b.at || a.delta - b.delta)
    let active = 0
    maxConcurrent = 0
    for (const event of events) {
      // Each start intersects all active intervals; ends at this instant sort first.
      if (event.delta > 0) overlapPairs += active
      active += event.delta
      maxConcurrent = Math.max(maxConcurrent, active)
    }
    anyOverlap = overlapPairs > 0
  }

  const byteFields = [
    'totalBytes',
    'toolBytes',
    'messageBytes',
    'appendedBytes',
    'firstResultBytes',
    'historyResultBytes',
    'historyBytes',
  ] as const
  const byteMeasured =
    !attributionUnknown &&
    entries !== undefined &&
    entries.length > 0 &&
    byteFields.every((key) => entries.every((entry) => typeof entry[key] === 'number'))
  let bytes
  if (!byteMeasured) {
    const reason = attributionUnknown
      ? 'request delegation attribution unknown; byte attribution unavailable'
      : entries === undefined || entries.length === 0
        ? 'provider byte receipts unavailable'
        : 'provider did not emit all byte scalars'
    unknown(reason)
    bytes = {
      known: false,
      reason,
      dedupKey: entries?.[0]?.dedupKey ?? null,
      fullRequest: null,
      toolDefinitions: null,
      firstAppendedResult: null,
      appendedResults: null,
      retransmittedHistory: null,
      retransmittedResults: null,
      perRequest: [],
    }
  } else {
    const perRequest = entries.map((entry) => ({
      index: entry.index ?? null,
      toolCalls: entry.toolCalls ?? null,
      totalBytes: entry.totalBytes ?? null,
      toolBytes: entry.toolBytes ?? null,
      messageBytes: entry.messageBytes ?? null,
      appendedBytes: entry.appendedBytes ?? null,
      appendedCount: entry.appendedCount ?? null,
      firstResultBytes: entry.firstResultBytes ?? null,
      firstResultCount: entry.firstResultCount ?? null,
      historyResultBytes: entry.historyResultBytes ?? null,
      historyBytes: entry.historyBytes ?? null,
    }))
    const withResult = entries.find((entry) => (entry.firstResultCount ?? 0) > 0)
    bytes = {
      known: true,
      reason: '',
      dedupKey: entries[0]?.dedupKey ?? null,
      fullRequest: sumField(entries, 'totalBytes'),
      toolDefinitions: sumField(entries, 'toolBytes'),
      firstAppendedResult: withResult?.firstResultBytes ?? null,
      appendedResults: sumField(entries, 'firstResultBytes'),
      retransmittedHistory: sumField(entries, 'historyBytes'),
      retransmittedResults: sumField(entries, 'historyResultBytes'),
      perRequest,
    }
  }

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
        unknownRows === 0 &&
        pending === 0 &&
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
    overlap: {
      known: overlapPairs !== null,
      scope: 'SDK pending intervals (tool/call to tool/result), not node-side execution',
      pairs: overlapPairs,
      maxConcurrent,
      any: anyOverlap,
      intervals,
      remoteExecution: {
        known: false,
        reason: 'node-side execution timestamps are not in the current receipts',
      },
    },
    bytes,
    usage,
    unknowns,
  }
}

export function failures(
  rows: readonly ObservedRow[],
  wire?: Pick<TurnWire, 'calls' | 'attributionUnknown'>,
) {
  const errors = rows.filter((row) => confirmedFailure(outcome(row)))
  const first = errors[0]
  let recovered: boolean | null = null
  if (first && !wire?.attributionUnknown) {
    const requests = wire?.calls ? unique(wire.calls, (call) => call.callId) : null
    const firstResponse = responseIndex(first, requests, rows.indexOf(first))
    const key = semanticKey(first)
    if (firstResponse !== null)
      recovered = rows.some((row, index) => {
        if (row.tool !== first.tool || outcome(row) !== 'ok') return false
        const response = responseIndex(row, requests, index)
        return response !== null && response > firstResponse && semanticKey(row) === key
      })
  }
  return {
    failed: errors.length,
    recovered,
    firstFailure: first
      ? { callId: first.callId, tool: publicTool(first.tool), result: outcome(first) }
      : null,
  }
}
