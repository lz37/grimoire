import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { toolArguments } from 'e2e/harness/arguments'

import { savedSolve, scorePair } from '../rescore.ts'
import { modelResponse } from '../runtime/model.ts'
import { capture } from '../runtime/sdk.ts'

import { callGaps } from './calls.ts'
import { phaseEvidence } from './evidence.ts'
import { solveTotals } from './inference.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

const identity = { mode: 'live', task: 'impact', variant: 'after' }
const failed = { ...identity, ok: false, reason: 'error', pass: false, rows: [] }
const call = { tool: 'edit', callId: 'a', request: 3, elapsedMs: 1, ...toolArguments('edit', {}) }
const row = { callId: 'a', tool: 'edit', input: {}, result: '', status: 'pending' }

await test('an HTTP 200 with a stream error is not an answer, and the review failure is independent', () => {
  const stream = modelResponse(0, true, [])
  stream.write(
    Buffer.from(
      'event: error\r\ndata: {"type":"error","error":{"type":"overloaded_error","message":"private"}}\r\n\r\n',
    ),
  )
  const receipt = stream.finish(200)
  assert.equal(receipt.kind, 'error')
  assert.equal(receipt.response.messageStop, false)
  assert.equal(receipt.response.errorType, 'overloaded_error')
  const solve = { ...failed, wire: { entries: [{ index: 0, ...receipt }] } }
  const review = { ...failed, wire: { error: 'missing prior assistant history', entries: [] } }
  const pair = scorePair(solve, review)
  assert.equal(pair.solve.diagnosis.category, 'provider-response')
  assert.equal(pair.review.diagnosis.category, 'harness')
  assert.doesNotMatch(JSON.stringify(pair), /private/u)
})

await test('mid-block EOF differs from transport disconnect, HTTP rejection and an empty response', () => {
  const calls: ProviderCall[] = []
  const stream = modelResponse(1, true, calls)
  stream.write(
    Buffer.from(
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"edit","id":"a","input":{}}}\n\n',
    ),
  )
  const truncated = stream.finish(200)
  assert.equal(truncated.response.incompleteTools, 1)
  assert.equal(truncated.response.failure, 'incomplete')
  assert.deepEqual(calls, [])
  assert.equal(modelResponse(2, true, calls).finish(200, true).response.failure, 'connection')
  const rejected = modelResponse(3, true, calls).finish(400)
  const solve = scorePair({ ...failed, wire: { entries: [rejected] } }, failed).solve
  assert.equal(solve.diagnosis.category, 'gateway')
  assert.equal(solve.diagnosis.responses?.[0].httpStatus, 400)
  const noText = modelResponse(4, false, calls)
  noText.write(Buffer.from('{"content":[],"stop_reason":"end_turn"}'))
  assert.equal(noText.finish(200).kind, 'unknown')
})

await test('recovered requests do not turn wrong answers into gateway failures', () => {
  const stream = modelResponse(1, true, [])
  const data = [
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'private' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ]
  for (const event of data) stream.write(Buffer.from(`data: ${JSON.stringify(event)}\n\n`))
  const entries = [modelResponse(0, true, []).finish(502), stream.finish(200)]
  const wire = { error: 'gateway HTTP 502', entries }
  const complete = { ...failed, reason: 'completed', ok: true, wire }
  const pair = scorePair(complete, { ...failed, reason: 'max-tokens' })
  assert.equal(pair.solve.diagnosis.category, 'task')
  assert.equal(pair.review.diagnosis.category, 'budget')
  assert.equal(entries[1].kind, 'text')
  assert.equal(entries[1].response.messageStop, true)
  assert.equal(entries[1].response.stopReason, 'end_turn')
  assert.doesNotMatch(JSON.stringify(pair), /private/u)
  assert.equal(scorePair({ ...complete, pass: true }, failed).solve.diagnosis.category, null)
})

await test('an uncommitted SDK attempt is not a dispatch; a committed assistant tool block narrows the gap', () => {
  const turn = capture()
  turn.observe({
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, id: 'p' },
  })
  const failure = {
    code: 'STREAM_CLOSED',
    status: 502,
    message: 'private',
    headers: { Authorization: 'private' },
  }
  const content = [{ type: 'tool-call', name: 'edit', id: 'a', arguments: 'private' }]
  turn.observe({
    type: 'assistant/attempt',
    data: {
      step: 2,
      message: { content },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure } } }],
    },
  })
  turn.observe({ type: 'assistant/message', surfaceOp: 'replace', data: { message: { content } } })
  turn.observe({ type: 'assistant/message', surfaceOp: 'append', data: { message: { content } } })
  turn.observe({
    type: 'turn/end',
    seq: 4,
    data: { turn: 1, reason: { kind: 'error', error: failure } },
  })
  const { sdk } = turn.finish('p')
  assert.deepEqual(sdk.failure, { code: 'STREAM_CLOSED', status: 502 })
  assert.equal(sdk.attempts[0].failure?.code, 'STREAM_CLOSED')
  assert.deepEqual(sdk.committed, [{ callId: 'a', tool: 'edit' }])
  assert.doesNotMatch(JSON.stringify(sdk), /private|Authorization/u)
  const wire = { calls: [call] }
  const pair = scorePair({ ...failed, wire, sdk }, failed)
  assert.equal(pair.solve.diagnosis.category, 'execution-gap')
  assert.deepEqual(pair.solve.diagnosis.gaps, [
    { request: 3, tool: 'edit', boundary: 'assistant-to-tool-call' },
  ])
  assert.equal(
    callGaps([], wire, 'solve', { ...sdk, committed: [] })?.[0].boundary,
    'provider-to-assistant',
  )
  assert.equal(callGaps([], wire, 'solve')?.[0].boundary, 'provider-to-sdk')
  assert.equal(callGaps([row], wire, 'solve', sdk)?.[0].boundary, 'tool-call-to-result')
  assert.deepEqual(callGaps([{ ...row, status: 'error' }], wire, 'solve', sdk), [])
  assert.equal(scorePair({ ...failed, sdk }, failed).solve.diagnosis.category, 'sdk-error')
  assert.equal(scorePair(failed, failed).solve.diagnosis.category, 'unknown')
})

await test('duplicate IDs, unrelated phases and delegated calls cannot prove a lost tool', () => {
  const wire = {
    calls: [call, { ...call, delegated: true }, { ...call, callId: 'b', phase: 'review' }],
  }
  assert.deepEqual(callGaps([], wire, 'solve'), [
    { request: 3, tool: 'edit', boundary: 'ambiguous' },
  ])
  assert.equal(callGaps([], { ...wire, attributionUnknown: true }, 'solve'), null)
  assert.equal(
    callGaps([{ ...row, tool: 'read' }], { calls: [call] }, 'solve')?.[0].boundary,
    'ambiguous',
  )
  assert.equal(scorePair({ ...failed, wire }, failed).solve.diagnosis.category, 'unknown')
})

await test('protected replay keeps validation fields and exit codes, never raw errors or commands', (t) => {
  const shell = { ...row, tool: 'shell', input: { command: 'private' }, status: 'error' }
  const rows = [
    {
      ...shell,
      result:
        'Error: invalid arguments: missing required property "workdir"; missing required property "timeout"; missing required property "private"',
    },
    { ...shell, callId: 'b', status: 'completed', result: '[exit 127]\nprivate' },
    {
      ...shell,
      callId: 'c',
      status: 'completed',
      result: '[exit 0]\nError: invalid arguments: missing required property "timeout"',
    },
    { ...shell, callId: 'd', result: 'bad_frame: private' },
  ]
  const bytes = JSON.stringify(
    phaseEvidence({
      ...failed,
      rows,
      sdk: { committed: [], attempts: [], failure: { code: 'PRIVATE', message: 'private' } },
      wire: {
        error: 'gateway connection failed: private',
        entries: [
          { index: 2, response: { httpStatus: 200, errorType: 'api_error', message: 'private' } },
        ],
      },
    }),
  )
  assert.doesNotMatch(bytes, /private/iu)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-diagnostic-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'impact-after-solve.json'), bytes)
  const { diagnosis } = savedSolve(dir, 'impact-after-solve.json')
  assert.deepEqual(diagnosis.toolFailures, [
    { index: 0, tool: 'shell', code: 'invalid_arguments', missing: ['workdir', 'timeout'] },
    { index: 1, tool: 'shell', exitCode: 127 },
    { index: 3, tool: 'shell', code: 'bad_frame' },
  ])
  assert.equal(diagnosis.sdkFailure?.code, 'other')
  assert.equal(diagnosis.providerError, 'gateway connection failed')
  assert.equal(diagnosis.responses?.[0].errorType, 'api_error')
})

await test('raw totals include failed inference and partial attempts without undoing a frozen solve', () => {
  const total = solveTotals(
    [
      { variant: 'before', pass: false, diagnosis: { solve: { category: 'task' } } },
      { variant: 'after', pass: false, diagnosis: { solve: { category: 'gateway' } } },
      { variant: 'after', pass: true, diagnosis: { solve: { category: null } } },
    ],
    [
      { variant: 'after' },
      { variant: 'after', solve: { pass: true, diagnosis: { category: null } } },
    ],
  )
  assert.deepEqual(total.after, {
    attempted: 4,
    passed: 2,
    incomplete: 2,
    failedBy: { gateway: 1, incomplete: 1 },
  })
  assert.deepEqual(total.before.failedBy, { task: 1 })
})
