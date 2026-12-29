import assert from 'node:assert/strict'
import test from 'node:test'

import { reloadEvidence } from '../review/handoff.ts'

import { failures } from './activity.ts'
import { measureTurn } from './metrics.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

import type { ObservedRow } from '../trace/rows.ts'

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
    requests: 3,
    requestLimit: 8,
    entries: [
      { ...entries(1)[0], phase: 'review' },
      { ...entries(1)[0], index: 1, delegated: true },
    ],
    calls: [call('a', 'read', 0, { phase: 'review' }), call('b', 'read', 1, { delegated: true })],
  }
  const rows = [row('a', 'read', {}, 'target_denied: hidden', { isError: true })]
  const review = measureTurn({ rows, wire, phase: 'review' })
  assert.equal(review.roundTrips, 1)
  assert.equal(review.provider.wire.requests, 3)
  assert.equal(review.provider.wire.requestLimit, 8)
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
const reviewReload = row(
  'c',
  'reload',
  { target: 'ws:lab', component: 'mcp', server: 'blame' },
  'blame: running',
)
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
  const delegatedLimit = measureTurn({
    rows,
    wire: {
      calls,
      requests: 10,
      requestLimit: 16,
      entries: [first, last],
      attributionUnknown: true,
    },
    callMode: 'multi',
  })
  assert.equal(delegatedLimit.roundTrips, null)
  assert.equal(delegatedLimit.provider.wire.requests, 10)
  assert.equal(delegatedLimit.provider.wire.requestLimit, 16)
  assert.equal(delegatedLimit.calls.planned, null)
  assert.equal(delegatedLimit.bytes.known, false)
  assert.equal(delegatedLimit.callModeSatisfied, null)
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

await test('stored result reads are separated from file reads, lists, first reads, continuations and repeats', () => {
  const id = 'a'.repeat(32)
  const rows = [
    row('file', 'read', { target: 'ws:lab', path: 'inventory.jsonl' }, '1:{}'),
    row('list', 'read', { target: 'result', path: '.' }, '1:00000000000000000000000000000000'),
    row(
      'first',
      'read',
      { target: 'result', path: id },
      `1:x\nnext: read { target: "result", path: "${id}", selector: ["-200"] }`,
    ),
    row('next', 'read', { target: 'result', path: id, selector: ['-200'] }, '1:y'),
    row('repeat', 'read', { target: 'result', path: id, selector: ['-200'] }, '1:y'),
    row('invalid', 'read', { target: 'result', path: './x' }, 'target_invalid: bad path'),
    row('legacy-list', 'result_ls', { target: 'ws:lab' }, '1:row'),
    row(
      'legacy-first',
      'result_read',
      { target: 'ws:lab', id: 'old-id' },
      '1:x\nnext: result_read { target: "ws:lab", id: "old-id", selector: ["-200"] }',
    ),
    row(
      'legacy-next',
      'result_read',
      { target: 'ws:lab', id: 'old-id', selector: ['-200'] },
      '1:y',
    ),
  ]
  const metrics = measureTurn({ rows })
  assert.deepEqual(metrics.calls.reads, {
    file: 1,
    resultList: 1,
    resultFirst: 1,
    resultContinuation: 1,
    resultRepeat: 1,
    resultInvalid: 1,
    legacyResultList: 1,
    legacyResultFirst: 1,
    legacyResultContinuation: 1,
    legacyResultRepeat: 0,
  })
  assert.equal(metrics.calls.continuations, 2)
})

await test('first missing arguments, corrections, recovery and repeats are not retries', () => {
  const failed = row(
    'a',
    'shell',
    { target: 'ws:lab', command: 'seq 1 12000' },
    'Error: invalid arguments: missing required property "workdir"; missing required property "timeout_ms"; missing required property "private"',
    { status: 'error', isError: true },
  )
  const corrected = row(
    'b',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
    '[exit 0]',
  )
  const repeated = row(
    'c',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
    '[exit 0]',
  )
  const again = row(
    'd',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000' },
    'Error: invalid arguments: missing required property "timeout_ms"',
    { status: 'error', isError: true },
  )
  const wire = {
    calls: [
      call('a', 'shell', 0),
      call('b', 'shell', 1),
      call('c', 'shell', 2),
      call('d', 'shell', 3),
    ],
    entries: entries(4),
  }
  const metrics = measureTurn({ rows: [failed, corrected, repeated, again], wire })
  assert.equal(metrics.calls.retries, 0)
  assert.equal(metrics.calls.repeated, 1)
  assert.deepEqual(metrics.arguments, {
    invalidCalls: 2,
    firstMissingCalls: 2,
    correctedCalls: 1,
    missingFields: { workdir: 1, timeout_ms: 2 },
  })
  assert.deepEqual(metrics.recovery, { failed: 2, retried: 0, recovered: 0, corrected: 1 })
})

await test('identical later success counts recovery while argument corrections stay separate', () => {
  const failed = row(
    'a',
    'write',
    { target: 'ws:lab', path: 'drift.json', content: 'x' },
    'upstream_error: busy',
  )
  const ok = row('b', 'write', { target: 'ws:lab', path: 'drift.json', content: 'x' }, 'ok')
  const wire = {
    calls: [call('a', 'write', 0), call('b', 'write', 1)],
    entries: entries(2),
  }
  const metrics = measureTurn({ rows: [failed, ok], wire })
  assert.equal(metrics.calls.retries, 1)
  assert.equal(metrics.arguments.invalidCalls, 0)
  assert.equal(metrics.arguments.correctedCalls, 0)
  assert.deepEqual(metrics.recovery, { failed: 1, retried: 1, recovered: 1, corrected: 0 })
})

await test('independent receiver receipts expose observed arrival while other rows stay unknown', () => {
  const receipt = '00000000-0000-4000-9000-000000000000'
  const input = {
    target: 'ws:lab',
    server: 'blame',
    tool: 'blame',
    arguments: { issues: 'a', limitations: 'b', suggestions: 'c' },
  }
  const feedback = row('f', 'mcp_tool_call', input, `BLAME_OK receipt=${receipt}`)
  const receiver = [
    {
      receipt,
      rpcId: 1,
      result: 'BLAME_OK' as const,
      elapsedMs: 1,
      arguments: {
        state: 'populated' as const,
        type: 'object',
        fields: { issues: 'string', limitations: 'string', suggestions: 'string' },
      },
    },
  ]
  const observed = measureTurn({ rows: [feedback], receiver })
  assert.equal(observed.arrival.known, true)
  assert.equal(observed.arrival.observed, 1)
  assert.equal(observed.arrival.unknown, 0)
  assert.equal(observed.arrival.complete, true)
  const partial = measureTurn({
    rows: [feedback, row('r', 'read', { target: 'ws:lab', path: 'a' }, '1:x')],
    receiver,
  })
  assert.equal(partial.arrival.observed, 1)
  assert.equal(partial.arrival.unknown, 1)
  assert.equal(partial.arrival.complete, false)
  const unavailable = measureTurn({ rows: [feedback] })
  assert.equal(unavailable.arrival.known, false)
  assert.equal(unavailable.arrival.observed, null)
  assert.equal(unavailable.arrival.unknown, null)
  assert.match(unavailable.arrival.reason ?? '', /unavailable/u)
})

await test('provider definitions and wire stay separate from byte receipts and unknown stays unknown', () => {
  const surface = [
    { name: 'read', bytes: 120, digest: 'a'.repeat(64) },
    { name: 'result_read', bytes: 60, digest: 'b'.repeat(64) },
    { name: 'result_ls', bytes: 40, digest: 'c'.repeat(64) },
  ]
  const legacy = measureTurn({ rows: [], wire: { surface } })
  assert.equal(legacy.provider.definitions.known, true)
  assert.equal(legacy.provider.definitions.count, 3)
  assert.equal(legacy.provider.definitions.bytes, 220)
  assert.equal(legacy.provider.definitions.resultEntry, 'legacy')
  assert.deepEqual(legacy.provider.definitions.names, ['read', 'result_ls', 'result_read'])
  assert.equal(legacy.provider.wire.surface, true)
  assert.equal(legacy.provider.wire.calls, false)
  assert.equal(legacy.provider.wire.requestLimit, null)
  const missing = measureTurn({ rows: [] })
  assert.equal(missing.provider.definitions.known, false)
  assert.equal(missing.provider.definitions.count, null)
  assert.equal(missing.provider.wire.requestLimit, null)
  assert.match(missing.provider.definitions.reason ?? '', /not captured/u)
})

await test('colliding parent and child call IDs cannot establish retry or recovery', () => {
  const failed = row(
    'x',
    'write',
    { target: 'ws:lab', path: 'drift.json', content: 'x' },
    'upstream_error: busy',
  )
  const ok = row('y', 'write', { target: 'ws:lab', path: 'drift.json', content: 'x' }, 'ok')
  for (const collision of [{ delegated: true }, { phase: 'review' }]) {
    const wire = {
      calls: [call('x', 'write', 0), call('x', 'write', 2, collision), call('y', 'write', 1)],
      entries: entries(2),
    }
    const metrics = measureTurn({ rows: [failed, ok], wire })
    assert.equal(metrics.calls.retries, 0)
    assert.equal(metrics.calls.firstAttempts, 2)
    assert.equal(metrics.recovery.retried, 0)
    assert.equal(metrics.recovery.recovered, 0)
    assert.equal(failures([failed, ok], wire).recovered, null)
  }
})

await test('result reads are not retries of a failed producer and an unavailable page does not offer continuation', () => {
  const id = 'b'.repeat(32)
  const producer = row(
    'p',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
    'upstream_error: busy',
  )
  const list = row('l', 'read', { target: 'result', path: '.' }, '1:id')
  const first = row('f', 'read', { target: 'result', path: id }, 'upstream_error: unavailable')
  const next = row(
    'n',
    'read',
    { target: 'result', path: id, selector: ['folded:2001-4000'] },
    '1:x',
  )
  const wire = {
    calls: [
      call('p', 'shell', 0),
      call('l', 'read', 1),
      call('f', 'read', 2),
      call('n', 'read', 3),
    ],
    entries: entries(4),
  }
  const metrics = measureTurn({ rows: [producer, list, first, next], wire })
  assert.equal(metrics.calls.retries, 0)
  assert.equal(metrics.calls.continuations, 0)
  assert.equal(metrics.calls.reads.file, 0)
  assert.equal(metrics.calls.reads.resultList, 1)
  assert.equal(metrics.calls.reads.resultFirst, 2)
  assert.equal(metrics.calls.reads.resultContinuation, 0)
  assert.equal(metrics.recovery.recovered, 0)
  assert.equal(metrics.arguments.correctedCalls, 0)
})

await test('operation identity uses the committed default target at call time across switches, failures and resets', () => {
  const setLab = row('d1', 'set_default_target', { target: 'ws:lab' }, 'default target: ws:lab')
  const readFail = row('r1', 'read', { path: 'inventory.jsonl' }, 'upstream_error: busy')
  const setMirror = row(
    'd2',
    'set_default_target',
    { target: 'ws:mirror' },
    'default target: ws:mirror',
  )
  const readOk = row('r2', 'read', { path: 'inventory.jsonl' }, '1:{}')
  const switched = measureTurn({ rows: [setLab, readFail, setMirror, readOk] })
  assert.equal(switched.calls.retries, 0)
  assert.equal(switched.calls.repeated, 0)
  assert.equal(switched.recovery.recovered, 0)
  assert.equal(failures([setLab, readFail, setMirror, readOk]).recovered, false)
  const sameTarget = [setLab, readFail, readOk]
  const retried = measureTurn({ rows: sameTarget })
  assert.equal(retried.calls.retries, 1)
  assert.equal(retried.recovery.recovered, 1)
  assert.equal(failures(sameTarget).recovered, true)
  const failedSet = row(
    'd3',
    'set_default_target',
    { target: 'ws:mirror' },
    'default target: ws:mirror',
    { status: 'error' },
  )
  const unchanged = [setLab, readFail, failedSet, readOk]
  assert.equal(measureTurn({ rows: unchanged }).calls.retries, 1)
  assert.equal(failures(unchanged).recovered, true)
  const reset = row('d4', 'set_default_target', {}, 'default target cleared')
  const cleared = [setLab, readFail, reset, readOk]
  assert.equal(measureTurn({ rows: cleared }).calls.retries, 0)
  assert.equal(failures(cleared).recovered, false)
})

await test('result page classification handles revisits, default selectors, actual hints and legacy reporting', () => {
  const id = 'c'.repeat(32)
  const next = (selector: string[]) =>
    `\nnext: read { target: "result", path: "${id}", selector: ${JSON.stringify(selector)} }`
  const read = (callId: string, selector: string[] | undefined, result: string) =>
    row(
      callId,
      'read',
      { target: 'result', path: id, ...(selector === undefined ? {} : { selector }) },
      result,
    )
  const revisit = measureTurn({
    rows: [
      read('a1', undefined, `1:a${next(['folded:2001-4000'])}`),
      read('b', ['folded:2001-4000'], `2001:b${next(['folded:4001-6000'])}`),
      read('a2', undefined, `1:a${next(['folded:2001-4000'])}`),
    ],
  })
  assert.equal(revisit.calls.reads.resultFirst, 1)
  assert.equal(revisit.calls.reads.resultContinuation, 1)
  assert.equal(revisit.calls.reads.resultRepeat, 1)
  assert.equal(revisit.calls.continuations, 1)
  const defaults = measureTurn({
    rows: [
      read('d1', undefined, '1:x'),
      read('d2', ['folded:1-2000'], '1:x'),
      read('d3', ['folded:1-2000'], '1:x'),
      read('d4', undefined, '1:x'),
    ],
  })
  assert.equal(defaults.calls.reads.resultFirst, 1)
  assert.equal(defaults.calls.reads.resultRepeat, 3)
  assert.equal(defaults.calls.reads.resultContinuation, 0)
  const jump = measureTurn({
    rows: [
      read('j1', undefined, `1:a${next(['folded:2001-4000'])}`),
      read('j2', ['folded:4001-6000'], '4001:c'),
      read('j3', ['folded:2001-4000'], `2001:b${next(['folded:4001-6000'])}`),
    ],
  })
  assert.equal(jump.calls.reads.resultFirst, 2)
  assert.equal(jump.calls.reads.resultContinuation, 1)
  assert.equal(jump.calls.reads.resultRepeat, 0)
  const legacyNext = (selector: string[]) =>
    `\nnext: result_read { target: "ws:lab", id: "old-id", selector: ${JSON.stringify(selector)} }`
  const legacyRead = (callId: string, selector: string[] | undefined, result: string) =>
    row(
      callId,
      'result_read',
      { target: 'ws:lab', id: 'old-id', ...(selector === undefined ? {} : { selector }) },
      result,
    )
  const legacy = measureTurn({
    rows: [
      legacyRead('l1', undefined, `1:a${legacyNext(['folded:2001-4000'])}`),
      legacyRead('l2', ['folded:2001-4000'], '2001:b'),
      legacyRead('l3', undefined, '1:a'),
      legacyRead('l4', ['folded:1-2000'], '1:a'),
    ],
  })
  assert.equal(legacy.calls.reads.legacyResultFirst, 1)
  assert.equal(legacy.calls.reads.legacyResultContinuation, 1)
  assert.equal(legacy.calls.reads.legacyResultRepeat, 2)
  assert.equal(legacy.calls.continuations, 1)
  const redactedShape = { state: 'populated' as const, type: 'object', fields: {} }
  const redactedRead = (callId: string, selector: string[] | undefined) =>
    row(
      callId,
      'read',
      { target: 'result', path: id, ...(selector === undefined ? {} : { selector }) },
      '',
      {
        observation: {
          outcome: 'ok' as const,
          shapes: { input: redactedShape, arguments: null },
          validReport: false,
          resultBytes: 1,
        },
      },
    )
  const redacted = measureTurn({
    rows: [
      redactedRead('s1', undefined),
      redactedRead('s2', ['folded:2001-4000']),
      redactedRead('s3', undefined),
    ],
  })
  assert.equal(redacted.calls.reads.resultFirst, 1)
  assert.equal(redacted.calls.reads.resultContinuation, 1)
  assert.equal(redacted.calls.reads.resultRepeat, 1)
})
