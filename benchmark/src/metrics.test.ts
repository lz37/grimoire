import assert from 'node:assert/strict'
import test from 'node:test'

import { reloadEvidence } from './score.ts'
import { failures, measureTurn } from './trace.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

import type { ObservedRow } from './trace.ts'

function call(callId: string, tool: string, request: number, extra = {}): ProviderCall {
  return {
    callId,
    tool,
    request,
    elapsedMs: 5,
    input: { state: 'populated', type: 'object', fields: { target: 'string', path: 'string' } },
    arguments: null,
    ...extra,
  }
}

function row(
  callId: string,
  tool: string,
  input: Record<string, unknown>,
  result: string,
  extra: Partial<ObservedRow> = {},
): ObservedRow {
  return { callId, tool, input, status: 'completed', result, ...extra }
}

function entries(count: number, firstCalls = 1) {
  return Array.from({ length: count }, (_, index) => ({
    index,
    kind: 'tool',
    phase: 'solve',
    toolCalls: index === 0 ? firstCalls : 1,
    totalBytes: 100 + index * 10,
    toolBytes: 40,
    messageBytes: 60 + index * 10,
    appendedBytes: 60,
    appendedCount: 1,
    firstResultBytes: index === 0 ? 0 : 20,
    firstResultCount: index === 0 ? 0 : 1,
    historyResultBytes: index === 0 ? 0 : 20,
    historyResultCount: index === 0 ? 0 : 1,
    historyBytes: index === 0 ? 0 : 60,
    dedupKey: 'tool_call_id',
  }))
}

await test('one response with multiple tool_calls is one model round trip and records observed overlap separately', () => {
  const calls = [call('c0', 'read', 0), call('c1', 'read', 0), call('w', 'write', 1)]
  const rows = [
    row('c0', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, '1:{}', {
      startedMs: 100,
      endedMs: 180,
    }),
    row('c1', 'read', { target: 'ws:mirror', path: 'inventory.jsonl' }, '1:{}', {
      startedMs: 110,
      endedMs: 170,
    }),
    row('w', 'write', { target: 'ws:lab', path: 'drift.json', content: '{}' }, 'wrote drift.json', {
      startedMs: 180,
      endedMs: 200,
    }),
  ]
  const wire = { requests: 2, titles: 0, calls, entries: entries(2, 2) }
  const metrics = measureTurn({ rows, wire, callMode: 'multi', tokens: null, mode: 'smoke' })
  assert.equal(metrics.roundTrips, 2)
  assert.equal(metrics.roundTripDetail.main, 2)
  assert.equal(metrics.responsesWithMultipleCalls, 1)
  assert.equal(metrics.maxCallsPerResponse, 2)
  assert.equal(metrics.callModeSatisfied, true)
  assert.equal(metrics.calls.planned, 3)
  assert.equal(metrics.calls.dshObserved, 3)
  assert.equal(metrics.calls.missing, 0)
  assert.equal(metrics.calls.succeeded, 3)
  assert.equal(metrics.overlap.known, true)
  assert.equal(metrics.overlap.pairs, 1)
  assert.equal(metrics.overlap.any, true)
  assert.equal(metrics.overlap.maxConcurrent, 2)
  assert.match(metrics.overlap.scope, /SDK pending intervals/u)
  assert.equal(metrics.overlap.remoteExecution.known, false)
  assert.equal(metrics.bytes.known, true)
  assert.equal(metrics.bytes.fullRequest, 210)
  assert.equal(metrics.bytes.toolDefinitions, 80)
  assert.equal(metrics.bytes.firstAppendedResult, 20)
  assert.equal(metrics.bytes.retransmittedHistory, 60)
  assert.equal(metrics.usage.tokens, null)
  assert.match(metrics.usage.reason, /scripted provider/u)
  assert.equal(metrics.calls.carrierArrived, null)
  assert.match(metrics.calls.carrierArrivedReason, /not part/u)
  assert.ok(metrics.unknowns.some((reason) => /carrier arrival/u.test(reason)))
})

await test('overlap counts each pair once across simultaneous starts and adjacent calls', () => {
  const rows = [
    row('later', 'read', {}, 'ok', { startedMs: 5, endedMs: 7 }),
    row('long', 'read', {}, 'ok', { startedMs: 1, endedMs: 6 }),
    row('other', 'read', {}, 'ok', { startedMs: 1, endedMs: 5 }),
    row('short', 'read', {}, 'ok', { startedMs: 2, endedMs: 5 }),
  ]
  const { overlap } = measureTurn({ rows })
  assert.equal(overlap.pairs, 4)
  assert.equal(overlap.maxConcurrent, 3)
})

await test('serial mode rejects a multi-call response and multi mode requires a dependent later step', () => {
  const calls = [call('a', 'read', 0), call('b', 'read', 0)]
  const rows = [
    row('a', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, 'ok'),
    row('b', 'read', { target: 'ws:mirror', path: 'inventory.jsonl' }, 'ok'),
  ]
  const once = measureTurn({
    rows,
    wire: { calls, entries: entries(1, 2) },
    callMode: 'serial',
  })
  assert.equal(once.callModeSatisfied, false)
  const multiNoDependent = measureTurn({
    rows,
    wire: { calls, entries: entries(1, 2) },
    callMode: 'multi',
  })
  assert.equal(multiNoDependent.callModeSatisfied, false)
  const multiWithDependent = measureTurn({
    rows: [...rows, row('w', 'write', { target: 'ws:lab', path: 'drift.json' }, 'ok')],
    wire: { calls: [...calls, call('w', 'write', 1)], entries: entries(2, 2) },
    callMode: 'multi',
  })
  assert.equal(multiWithDependent.callModeSatisfied, true)
})

await test('a missing service response and duplicate call IDs are visible, not zero-filled', () => {
  const calls = [call('a', 'read', 0), call('b', 'read', 0)]
  const rows = [row('a', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, 'ok')]
  const metrics = measureTurn({ rows, wire: { calls, entries: entries(1, 2) }, callMode: 'multi' })
  assert.equal(metrics.calls.planned, 2)
  assert.equal(metrics.calls.dshObserved, 1)
  assert.equal(metrics.calls.missing, 1)
  assert.equal(metrics.calls.unmatchedRows, 0)
  assert.equal(metrics.callModeSatisfied, false)
  const duplicate = measureTurn({
    rows: [row('a', 'read', { target: 'ws:lab', path: 'a' }, 'ok')],
    wire: {
      calls: [call('a', 'read', 0), call('a', 'read', 0)],
      entries: entries(1),
    },
  })
  assert.equal(duplicate.calls.duplicateProviderIds, 1)
  assert.equal(duplicate.calls.plannedUnique, 1)
})

await test('retry is not counted as an initial attempt and different arguments are not retries', () => {
  const failed = row(
    'a',
    'write',
    { target: 'ws:lab', path: 'drift.json', content: 'x' },
    'upstream_error: busy',
  )
  const retried = row('b', 'write', { target: 'ws:lab', path: 'drift.json', content: 'x' }, 'ok')
  const again = row('c', 'write', { target: 'ws:lab', path: 'drift.json', content: 'x' }, 'ok')
  const metrics = measureTurn({
    rows: [failed, retried, again],
    wire: {
      calls: [call('a', 'write', 0), call('b', 'write', 1), call('c', 'write', 2)],
      entries: entries(3),
    },
  })
  assert.equal(metrics.calls.retries, 1)
  assert.equal(metrics.calls.firstAttempts, 2)
  assert.equal(metrics.calls.succeeded, 2)
  assert.equal(metrics.calls.errors, 1)
  const distinct = measureTurn({
    rows: [
      row('a', 'read', { target: 'ws:lab', path: 'a' }, 'upstream_error: busy'),
      row('b', 'read', { target: 'ws:lab', path: 'b' }, 'ok'),
    ],
    wire: { calls: [call('a', 'read', 0), call('b', 'read', 1)], entries: entries(2) },
  })
  assert.equal(distinct.calls.retries, 0)
  assert.equal(distinct.calls.firstAttempts, 2)
})

await test('subtask and feedback receipts stay separate from the main solve round trips', () => {
  const mainCall = call('main', 'read', 0)
  const childCall = call('child', 'read', 1, { delegated: true })
  const feedbackCall = call('fb', 'mcp_tool_call', 2, { phase: 'feedback' })
  const wire = {
    titles: 1,
    calls: [mainCall, childCall, feedbackCall],
    entries: [
      { ...entries(1)[0], index: 0, toolCalls: 1 },
      { ...entries(1)[0], index: 1, delegated: true, toolCalls: 1 },
      { ...entries(1)[0], index: 2, phase: 'feedback', toolCalls: 1 },
    ],
  }
  const metrics = measureTurn({
    rows: [row('main', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, 'ok')],
    wire,
  })
  assert.equal(metrics.roundTrips, 1)
  assert.equal(metrics.roundTripDetail.main, 1)
  assert.equal(metrics.roundTripDetail.subagent, 1)
  assert.equal(metrics.roundTripDetail.feedback, 1)
  assert.equal(metrics.roundTripDetail.title, 1)
  assert.equal(metrics.calls.planned, 1)
  assert.equal(metrics.calls.subagentPlanned, 1)
  assert.equal(metrics.calls.feedbackPlanned, 1)
})

await test('review metrics exclude delegated traffic and keep refusals distinct from transport failures', () => {
  const wire = {
    entries: [
      { ...entries(1)[0], phase: 'review' },
      { ...entries(1)[0], index: 1, delegated: true },
    ],
    calls: [call('a', 'read', 0, { phase: 'review' }), call('b', 'read', 1, { delegated: true })],
  }
  const rows = [row('a', 'read', {}, 'target_denied: hidden', { isError: true })]
  const review = measureTurn({ rows, wire, phase: 'review' })
  assert.equal(review.roundTrips, 1)
  assert.equal(review.calls.planned, 1)
  assert.equal(review.calls.refused, 1)
  assert.equal(review.bytes.fullRequest, 100)
  assert.equal(
    measureTurn({ rows: [row('a', 'shell', {}, 'ok')], wire, phase: 'review' }).calls.missing,
    1,
  )
})

await test('unsupported receipt dimensions stay null with reasons, never zero', () => {
  const metrics = measureTurn({
    rows: [row('a', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, 'ok')],
    wire: { requests: 1, calls: [call('a', 'read', 0)], entries: [{ index: 0, toolCalls: 1 }] },
  })
  assert.equal(metrics.bytes.known, false)
  assert.equal(metrics.bytes.fullRequest, null)
  assert.equal(metrics.bytes.toolDefinitions, null)
  assert.match(metrics.bytes.reason, /byte receipts|byte scalars/u)
  assert.equal(metrics.overlap.known, false)
  assert.equal(metrics.overlap.pairs, null)
  assert.equal(metrics.overlap.any, null)
  assert.ok(metrics.unknowns.length >= 3)
})

const opening = (callId: string, node: string, alias: string): ObservedRow => ({
  callId,
  tool: 'ws_open',
  input: { target: `node:${node}`, path: '/work', name: alias },
  status: 'completed',
  result: `target=ws:${alias} node=${node} workspace=${alias} path=/work (running) lifecycle=open holders=1`,
})
const reviewAbsent = row(
  'b',
  'mcp_ls',
  { target: 'ws:lab' },
  '1:No MCP tools.\n\n[config changed] target=ws:lab\nmcp added: blame (not applied).',
)
const reviewReload = row('c', 'mcp_reload', { target: 'ws:lab', server: 'blame' }, 'blame: running')
const reviewListed = row(
  'd',
  'mcp_ls',
  { target: 'ws:lab' },
  '3:| blame | blame | Report feedback |',
)

await test('first open of another isolated workspace is not a reopen; same workspace is', () => {
  const solve = [opening('a', 'bench', 'lab'), opening('b', 'peer', 'mirror')]
  const review = [reviewAbsent, reviewReload, reviewListed]
  assert.equal(reloadEvidence(solve, review).path, 'explicit reload')
  const duplicate = reloadEvidence([...solve, opening('c', 'bench', 'lab')], review)
  assert.equal(duplicate.path, 'reopened')
  assert.equal(reloadEvidence(solve, [...review, opening('e', 'bench', 'lab')]).path, 'reopened')
  const otherInReview = reloadEvidence(solve, [...review, opening('f', 'peer', 'mirror')])
  assert.equal(otherInReview.path, 'explicit reload')
})

await test('call mode fails for parent/child call ID collisions and mixed agents', () => {
  const calls = [call('c0', 'read', 0), call('c1', 'read', 0), call('w', 'write', 1)]
  const rows = [
    row('c0', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, 'ok', {
      startedMs: 0,
      endedMs: 10,
    }),
    row('c1', 'read', { target: 'ws:mirror', path: 'inventory.jsonl' }, 'ok', {
      startedMs: 1,
      endedMs: 11,
    }),
    row('w', 'write', { target: 'ws:lab', path: 'drift.json' }, 'ok', {
      startedMs: 11,
      endedMs: 12,
    }),
  ]
  const clean = measureTurn({
    rows,
    wire: { calls, entries: entries(2, 2) },
    callMode: 'multi',
  })
  assert.equal(clean.callModeSatisfied, true)
  const collision = measureTurn({
    rows,
    wire: {
      calls: [...calls, call('c0', 'read', 2, { delegated: true })],
      entries: [{ ...entries(1)[0], index: 2, delegated: true, toolCalls: 1 }],
    },
    callMode: 'multi',
  })
  assert.equal(collision.calls.duplicateProviderIds, 1)
  assert.equal(collision.callModeSatisfied, false)
  const mixed = measureTurn({
    rows,
    wire: {
      calls: [...calls, call('child', 'read', 2, { delegated: true })],
      entries: [
        { ...entries(1)[0], index: 0 },
        { ...entries(1)[0], index: 1 },
        { ...entries(1)[0], index: 2, delegated: true },
      ],
    },
    callMode: 'multi',
  })
  assert.equal(mixed.callModeSatisfied, false)
})

await test('call mode cannot be proven by a contradictory or incomplete request ledger', () => {
  const calls = [call('a', 'read', 0), call('b', 'read', 0), call('c', 'write', 1)]
  const rows = calls.map((c) => row(c.callId, c.tool, {}, 'ok'))
  const [first, last] = entries(2, 2)
  for (const receipts of [
    entries(2),
    [first],
    [first, last, last],
    [first, { ...last, index: 2 }],
  ]) {
    assert.equal(
      measureTurn({ rows, wire: { calls, entries: receipts }, callMode: 'multi' })
        .callModeSatisfied,
      false,
    )
  }
  const mixed = measureTurn({
    rows,
    wire: { calls, requests: 2, entries: [first, last], attributionUnknown: true },
    callMode: 'multi',
  })
  assert.equal(mixed.roundTrips, null)
  assert.equal(mixed.calls.planned, null)
  assert.equal(mixed.bytes.known, false)
  assert.equal(mixed.callModeSatisfied, null)
})

await test('only a confirmed failure observed by a later response can be retried', () => {
  const failed = row('a', 'read', {}, 'upstream_error: busy')
  const ok = row('b', 'read', {}, 'ok')
  const batch = { calls: [call('a', 'read', 0), call('b', 'read', 0)], entries: entries(1, 2) }
  const serial = { calls: [call('a', 'read', 0), call('b', 'read', 1)], entries: entries(2) }
  assert.equal(measureTurn({ rows: [failed, ok], wire: batch }).calls.retries, 0)
  assert.equal(failures([failed, ok], batch).recovered, false)
  assert.equal(failures([failed, ok], serial).recovered, true)
  for (const first of [
    { ...failed, status: 'pending' },
    { ...failed, ambiguous: true },
  ]) {
    assert.equal(measureTurn({ rows: [first, ok], wire: serial }).calls.retries, 0)
    assert.equal(failures([first, ok], serial).recovered, null)
  }
})

await test('failure recovery never conflates distinct targets or paths', () => {
  const failedA = row(
    'a',
    'read',
    { target: 'ws:lab', path: 'inventory.jsonl' },
    'upstream_error: busy',
  )
  const okB = row('b', 'read', { target: 'ws:mirror', path: 'inventory.jsonl' }, '1:{}')
  assert.equal(failures([failedA, okB]).recovered, false)
  const okOtherPath = row('c', 'read', { target: 'ws:lab', path: 'other.jsonl' }, '1:{}')
  assert.equal(failures([failedA, okOtherPath]).recovered, false)
  const retryA = row('d', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, '1:{}')
  assert.equal(failures([failedA, retryA]).recovered, true)
})
