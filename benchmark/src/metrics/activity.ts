import { isDeepStrictEqual } from 'node:util'

import { object } from 'e2e/harness/arguments'

import { ownPhase } from '../runtime/wire.ts'
import { responseIndex, traceCalls, uniqueBy } from '../trace/calls.ts'
import {
  confirmedFailure,
  outcome,
  PUBLIC_FIELDS,
  semanticKeys,
  toolDiagnostic,
  toolLabel,
} from '../trace/rows.ts'

import { readActivity } from './reads.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

import type { ReceiverCall } from '../review/blame.ts'
import type { TurnWire } from '../runtime/wire.ts'
import type { ObservedRow, Outcome, ToolDiagnostic } from '../trace/rows.ts'

import type { ReadCounts } from './reads.ts'

export interface CallOutcomes {
  succeeded: number
  errors: number
  refused: number
  cancelled: number
  pending: number
  unknown: number
}

export interface ArgumentMetrics {
  invalidCalls: number
  firstMissingCalls: number
  correctedCalls: number
  missingFields: Record<string, number>
}

export interface RecoveryMetrics {
  failed: number
  retried: number
  recovered: number
  corrected: number
}

export interface ArrivalMetrics {
  known: boolean
  observed: number | null
  unknown: number | null
  complete: boolean | null
  scope: string
  reason: string | null
}

export interface TurnActivity {
  outcomes: CallOutcomes
  retries: number
  firstAttempts: number
  continuations: number
  reads: ReadCounts
  repeated: number
  arguments: ArgumentMetrics
  recovery: RecoveryMetrics
  arrival: ArrivalMetrics
}

export interface FailureCall {
  readonly callId: string
  readonly tool: string
  readonly result: Outcome
}

export interface FailureSummary {
  readonly failed: number
  readonly recovered: boolean | null
  readonly firstFailure: FailureCall | null
}

interface FirstMissing {
  index: number
  response: number | null
  tool: string
  input: unknown
  missing: string[]
}

function containsInput(base: unknown, candidate: unknown): boolean {
  if (isDeepStrictEqual(base, candidate)) return true
  if (object(base) && object(candidate)) {
    return Object.keys(base).every(
      (key) => Object.hasOwn(candidate, key) && containsInput(base[key], candidate[key]),
    )
  }
  return false
}

function measureArrival(
  rows: readonly ObservedRow[],
  wire: TurnWire | null | undefined,
  receiver: readonly ReceiverCall[] | undefined,
): ArrivalMetrics {
  const scope =
    'independently bound downstream receiver receipts; dsh rows and provider calls are not node arrival'
  if (receiver === undefined) {
    return {
      known: false,
      observed: null,
      unknown: null,
      complete: null,
      scope,
      reason: 'independent downstream receiver receipts unavailable',
    }
  }
  const trace = traceCalls(rows, wire?.attributionUnknown ? undefined : wire?.calls, receiver)
  const observed = trace.filter((call) => call.receiver !== null).length
  const unknown = rows.length - observed
  return {
    known: true,
    observed,
    unknown,
    complete: observed === rows.length,
    scope,
    reason:
      observed === rows.length ? null : 'some rows have no independent downstream receiver receipt',
  }
}

export function measureActivity(input: {
  readonly rows: readonly ObservedRow[]
  readonly wire?: TurnWire | null
  readonly phase: 'solve' | 'review'
  readonly receiver?: readonly ReceiverCall[]
}): TurnActivity {
  const { rows, wire, phase } = input
  const outcomes = rows.map(outcome)
  let requests: Map<string, ProviderCall | null> | null = null
  if (wire?.calls !== undefined) {
    const unique = uniqueBy(wire.calls, (call) => call.callId)
    requests = new Map()
    for (const call of wire.calls) {
      const ambiguous = unique.get(call.callId) !== call
      requests.set(
        call.callId,
        !wire.attributionUnknown && !ambiguous && ownPhase(call, phase) ? call : null,
      )
    }
  }

  const keys = semanticKeys(rows)
  const counts: CallOutcomes = {
    succeeded: 0,
    errors: 0,
    refused: 0,
    cancelled: 0,
    pending: 0,
    unknown: 0,
  }
  let retries = 0
  const failuresByKey = new Map<string, number>()
  const okByKey = new Map<string, number>()
  for (const [index, row] of rows.entries()) {
    const result = outcomes[index]
    if (result === 'ok') {
      counts.succeeded++
      const key = keys[index]
      okByKey.set(key, (okByKey.get(key) ?? 0) + 1)
    } else if (result === 'pending') counts.pending++
    else if (result === 'unknown') counts.unknown++
    else if (result === 'refused') {
      if (row.result.trimStart().startsWith('cancelled:')) counts.cancelled++
      else counts.refused++
    } else counts.errors++
    if (result === 'pending' || result === 'unknown' || (result === 'ok' && !failuresByKey.size))
      continue
    const response = responseIndex(row, requests, index)
    if (response === null) continue
    const key = keys[index]
    const prior = failuresByKey.get(key)
    // Two calls in one response cannot have observed each other's outcomes.
    if (prior !== undefined && prior < response) {
      retries++
      if (result === 'ok') failuresByKey.delete(key)
    }
    if (result !== 'ok') failuresByKey.set(key, response)
  }

  const repeated = [...okByKey.values()].reduce((total, count) => total + Math.max(count - 1, 0), 0)
  const reads = readActivity(rows)

  const diagnostics: (ToolDiagnostic | undefined)[] = rows.map(
    (row, index) =>
      row.observation?.diagnostic ??
      (confirmedFailure(outcomes[index]) ? toolDiagnostic(row) : undefined),
  )
  const firstMissing = new Map<string, FirstMissing>()
  const missingFields: Record<string, number> = {}
  let invalidCalls = 0
  for (const [index, row] of rows.entries()) {
    const diagnostic = diagnostics[index]
    if (!diagnostic || !('code' in diagnostic) || diagnostic.code !== 'invalid_arguments') continue
    invalidCalls++
    const rawMissing: unknown = 'missing' in diagnostic ? diagnostic.missing : undefined
    const missing = Array.isArray(rawMissing)
      ? rawMissing.filter(
          (field): field is string =>
            typeof field === 'string' && Object.hasOwn(PUBLIC_FIELDS, field),
        )
      : []
    if (missing.length === 0) continue
    const key = keys[index]
    if (firstMissing.has(key)) continue
    firstMissing.set(key, {
      index,
      response: responseIndex(row, requests, index),
      tool: row.tool,
      input: row.input,
      missing: [...missing],
    })
    for (const field of missing) missingFields[field] = (missingFields[field] ?? 0) + 1
  }

  let correctedCalls = 0
  for (const failure of firstMissing.values()) {
    if (failure.response === null) continue
    const corrected = rows.some((candidate, index) => {
      if (index <= failure.index || candidate.tool !== failure.tool) return false
      if (outcomes[index] !== 'ok') return false
      const response = responseIndex(candidate, requests, index)
      if (response === null || response <= (failure.response ?? 0)) return false
      if (!object(candidate.input)) return false
      const candidateInput = candidate.input
      if (!failure.missing.every((field) => Object.hasOwn(candidateInput, field))) return false
      return (
        containsInput(failure.input, candidateInput) &&
        !isDeepStrictEqual(failure.input, candidateInput)
      )
    })
    if (corrected) correctedCalls++
  }

  const firstFailureResponse = new Map<string, number>()
  const recoveredKeys = new Set<string>()
  let failed = 0
  for (const [index, row] of rows.entries()) {
    if (confirmedFailure(outcomes[index])) failed++
    const response = responseIndex(row, requests, index)
    if (response === null) continue
    const key = keys[index]
    if (confirmedFailure(outcomes[index])) {
      const prior = firstFailureResponse.get(key)
      if (prior === undefined || response < prior) firstFailureResponse.set(key, response)
    } else if (outcomes[index] === 'ok') {
      const prior = firstFailureResponse.get(key)
      if (prior !== undefined && prior < response) recoveredKeys.add(key)
    }
  }

  return {
    outcomes: counts,
    retries,
    firstAttempts: rows.length - retries,
    continuations: reads.continuations,
    reads: reads.counts,
    repeated,
    arguments: {
      invalidCalls,
      firstMissingCalls: firstMissing.size,
      correctedCalls,
      missingFields,
    },
    recovery: {
      failed,
      retried: retries,
      recovered: recoveredKeys.size,
      corrected: correctedCalls,
    },
    arrival: measureArrival(rows, wire, input.receiver),
  }
}

export function failures(
  rows: readonly ObservedRow[],
  wire?: Pick<TurnWire, 'calls' | 'attributionUnknown'>,
): FailureSummary {
  const keys = semanticKeys(rows)
  const errors = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => confirmedFailure(outcome(row)))
  const first = errors[0]
  let recovered: boolean | null = null
  if (first && !wire?.attributionUnknown) {
    const requests = wire?.calls ? uniqueBy(wire.calls, (call) => call.callId) : null
    const firstResponse = responseIndex(first.row, requests, first.index)
    const key = keys[first.index]
    if (firstResponse !== null)
      recovered = rows.some((row, index) => {
        if (row.tool !== first.row.tool || outcome(row) !== 'ok') return false
        const response = responseIndex(row, requests, index)
        return response !== null && response > firstResponse && keys[index] === key
      })
  }
  return {
    failed: errors.length,
    recovered,
    firstFailure: first
      ? {
          callId: first.row.callId,
          tool: toolLabel(first.row.tool),
          result: outcome(first.row),
        }
      : null,
  }
}
