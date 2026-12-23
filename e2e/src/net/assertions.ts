import assert from 'node:assert/strict'

import { correlatedResults } from '../harness/scripted.ts'

import { providerRequests } from './profile.ts'

import type { ToolRow } from '../harness/events.ts'

import type { Case } from './profile.ts'

export function providerResults(test: Case, delegated: boolean) {
  const latest = providerRequests(test.id, delegated).at(-1)
  if (latest === undefined)
    throw new Error(`${test.id}: no ${delegated ? 'child' : 'parent'} provider request`)
  return correlatedResults(latest.messages)
}

export interface ParentResult {
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly content: string
  readonly callId: string
}

export type TraceEntry = {
  readonly event: string
  readonly tool?: string
  readonly gate?: string
  readonly id?: number | string
}

/**
 * Correlate each parent provider result with the dsh row for the same scripted
 * step by call id, tool name, arguments and (unless overridden for a truncated
 * long result) content. A swapped id, marker or payload fails instead of lining
 * up positionally.
 */
export function assertParentCorrelation(
  label: string,
  steps: readonly { readonly tool?: string }[],
  rows: readonly ToolRow[],
  results: readonly ParentResult[],
  overrides: Readonly<Record<number, (result: ParentResult, row: ToolRow) => void>> = {},
): void {
  assert.equal(rows.length, steps.length, `${label}: parent dsh row count`)
  assert.equal(results.length, steps.length, `${label}: parent provider result count`)
  for (const [index, step] of steps.entries()) {
    const row = rows[index]
    const result = results[index]
    assert(row !== undefined && result !== undefined)
    assert.equal(row.tool, step.tool, `${label}: step ${index} dsh tool`)
    assert.equal(result.tool, step.tool, `${label}: step ${index} provider tool`)
    assert.equal(
      result.callId,
      row.callId,
      `${label}: step ${index} provider call id differs from dsh call id`,
    )
    assert.deepEqual(
      result.args,
      row.input,
      `${label}: step ${index} provider arguments differ from dsh arguments`,
    )
    const override = overrides[index]
    if (override === undefined)
      assert.equal(
        result.content.trim(),
        row.result.trim(),
        `${label}: step ${index} provider content differs from dsh content`,
      )
    else override(result, row)
  }
}

/** Exactly one delivered response or aborted request for the old gated call. */
export function oldInflightSettlement(
  trace: readonly TraceEntry[],
  receiptId: number | string | undefined,
): 'reply' | 'abort' {
  assert(receiptId !== undefined, 'old gated call has no request id')
  const replies = trace.filter(
    (entry) =>
      entry.event === 'reply' &&
      entry.tool === 'gated' &&
      entry.gate === 'ws-old-call' &&
      entry.id === receiptId,
  )
  const aborts = trace.filter(
    (entry) =>
      entry.event === 'abort' &&
      entry.tool === 'gated' &&
      entry.gate === 'ws-old-call' &&
      entry.id === receiptId,
  )
  assert.equal(
    replies.length + aborts.length,
    1,
    'old gated call must have exactly one endpoint outcome',
  )
  return replies.length === 1 ? 'reply' : 'abort'
}

/**
 * An aborted old in-flight call may only report the exact gated answer backed
 * by a delivered reply, or a genuine failure backed by an observed abort. A
 * stale answer from the earlier inspect call is rejected in both cases.
 */
export function assertOldInflightOutcome(
  content: string,
  marker: string,
  trace: readonly TraceEntry[],
  receiptId: number | string | undefined,
): void {
  const outcome = oldInflightSettlement(trace, receiptId)
  if (outcome === 'reply') {
    assert.equal(
      content.trim(),
      `${marker} gate:ws-old-call:old-inflight`,
      'old gated call did not return the exact gated response',
    )
    return
  }
  assert(!content.includes(marker), 'aborted gated call returned stale endpoint content')
  assert.match(
    content,
    /cancel|clos|disconn|unavailable|failed|stopped|error|gone/iu,
    'aborted gated call did not report a failure',
  )
}

/** Race an endpoint wait against the scenario promise so an early run failure aborts cleanup. */
export function waitForRun<T>(run: Promise<unknown>, wait: Promise<T>, label: string): Promise<T> {
  const failed = run.then(
    () => {
      throw new Error(`${label}: scenario ended before the endpoint event`)
    },
    (error: unknown) => {
      throw error
    },
  )
  return Promise.race([wait, failed])
}

export function assertInspect(row: ToolRow, marker: string, args: Record<string, unknown>) {
  assert.equal(row.status, 'completed', row.result.slice(0, 350))
  assert.deepEqual(JSON.parse(row.result), { marker, tool: 'inspect', arguments: args })
}

export function assertDescribed(row: ToolRow, marker: string, tool: string) {
  assert.equal(row.status, 'completed', row.result.slice(0, 350))
  assert(
    row.result.includes(`## ${tool}`),
    `missing heading for ${tool}: ${row.result.slice(0, 300)}`,
  )
  assert(row.result.includes(`${marker} ${tool}`), `missing ${marker} marker in describe`)
}

export function assertRejected(row: ToolRow, field: string) {
  assert(row.result.includes(field), `rejection did not name ${field}: ${row.result.slice(0, 350)}`)
  assert.match(
    row.result,
    /bad_frame|invalid arguments|invalid_arguments|unknown_property|type|minimum/iu,
  )
}

export function inputOf(row: ToolRow): Record<string, unknown> {
  assert(row.input && typeof row.input === 'object')
  return row.input as Record<string, unknown>
}

export function assertNoMarker(row: ToolRow, marker: string) {
  assert(!row.result.includes(marker), `unexpected ${marker} in ${row.tool} result`)
}
