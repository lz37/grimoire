import { isDeepStrictEqual } from 'node:util'

import { object, toolArguments } from 'e2e/harness/arguments'
import { valueOf } from 'e2e/harness/events'

import { fields, valid } from './blame.ts'

import type { ProviderCall, Shape } from 'e2e/harness/arguments'
import type { ToolRow } from 'e2e/harness/events'

import type { ReceiverCall } from './blame.ts'

export interface ObservedRow extends ToolRow {
  elapsedMs?: number | null
  isError?: boolean
  ambiguous?: boolean
}

export function outcome(row: ObservedRow) {
  if (row.ambiguous) return 'unknown'
  if (row.status === 'pending') return 'pending'
  const text = row.result.trimStart()
  if (/^upstream_error\b/u.test(text)) return 'upstream_error'
  if (row.isError || (text.startsWith('{') && valueOf(row)?.isError === true)) return 'isError'
  if (row.status !== 'completed') return 'error'
  if (row.tool === 'shell' && /^\[exit (?!0\])[-+]?\d+\]/u.test(text)) return 'nonzero_exit'
  if (
    /^(?:target_invalid|bad_frame|timeout|cancelled|mcp_unavailable|permission_denied|path_invalid):/u.test(
      text,
    )
  )
    return 'refused'
  return 'ok'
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
    const raw = unambiguous && candidate?.tool === tool ? candidate : null
    const key = receipt(row)
    const upstream =
      unambiguous && key && returned.get(key) === row ? (accepted.get(key) ?? null) : null
    const result = unambiguous ? outcome(row) : 'unknown'
    const dsh = toolArguments(tool, row.input)
    const report = isFeedback(row) && object(row.input) && valid(row.input.arguments)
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
      elapsedMs: row.elapsedMs ?? null,
      provider: raw,
      dsh,
      receiver: upstream,
      attribution: attribution(raw, dsh.input, dsh.arguments, upstream),
      delivered,
    }
  })
}

export function failures(rows: readonly ObservedRow[]) {
  const errors = rows.filter((row) => outcome(row) !== 'ok')
  const first = errors[0]
  const recovered = first
    ? rows.slice(rows.indexOf(first) + 1).some((row) => {
        if (row.tool !== first.tool || outcome(row) !== 'ok') return false
        if (row.tool !== 'mcp_tool_call') return true
        return (
          object(row.input) &&
          object(first.input) &&
          row.input.server === first.input.server &&
          row.input.tool === first.input.tool &&
          row.input.target === first.input.target
        )
      })
    : null
  return {
    failed: errors.length,
    recovered,
    firstFailure: first ? { callId: first.callId, tool: first.tool, result: outcome(first) } : null,
  }
}
