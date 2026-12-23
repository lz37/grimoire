import { isDeepStrictEqual } from 'node:util'

import { object, toolArguments } from 'e2e/harness/arguments'

import { fields, valid } from '../review/blame.ts'
import { ownPhase } from '../runtime/wire.ts'

import {
  confirmedFailure,
  feedbackReceipt,
  isFeedback,
  outcome,
  toolDiagnostic,
  toolLabel,
} from './rows.ts'

import type { ProviderCall, Shape } from 'e2e/harness/arguments'

import type { ReceiverCall } from '../review/blame.ts'
import type { TurnWire } from '../runtime/wire.ts'

import type { SdkEvidence } from './inference.ts'
import type { ObservedRow } from './rows.ts'

export function uniqueBy<T>(items: readonly T[], key: (item: T) => string | undefined) {
  const index = new Map<string, T | null>()
  for (const item of items) {
    const id = key(item)
    if (id) index.set(id, index.has(id) ? null : item)
  }
  return index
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
  const calls = uniqueBy(rows, (r) => r.callId)
  const model = uniqueBy(provider, (p) => p.callId)
  const returned = uniqueBy(rows, feedbackReceipt)
  const accepted = uniqueBy(receiver ?? [], (r) => r.receipt)
  return rows.map((row) => {
    const { callId, tool } = row
    const unambiguous = !row.ambiguous && calls.get(callId) === row
    const candidate = model.get(callId)
    const raw = unambiguous && candidate?.tool === tool && !candidate.delegated ? candidate : null
    const key = feedbackReceipt(row)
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

// Distinguish a missing commit from a missing dispatch only for instrumented turns.
// A duplicate ID or a conflicting tool name cannot establish either boundary.
export function callGaps(
  rows: readonly ObservedRow[],
  wire: Pick<TurnWire, 'calls' | 'attributionUnknown'> | undefined,
  phase: 'solve' | 'review',
  sdk?: SdkEvidence,
) {
  if (wire?.attributionUnknown || !wire?.calls) return null
  const planned = uniqueBy(wire.calls, (call) => call.callId)
  const observed = uniqueBy(rows, (row) => row.callId)
  const committed = sdk && uniqueBy(sdk.committed, (call) => call.callId)
  const gaps = []
  for (const call of wire.calls) {
    if (!ownPhase(call, phase)) continue
    const id = call.callId
    const row = observed.get(id)
    const message = committed?.get(id)
    const tool = toolLabel(call.tool)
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

export function responseIndex(
  row: ObservedRow,
  calls: Map<string, ProviderCall | null> | null,
  index: number,
): number | null {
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
