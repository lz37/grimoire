import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ProtocolError } from '@modelcontextprotocol/client'
import { object } from 'e2e/harness/arguments'

import { failures } from '../metrics/activity.ts'
import { isPhase, rescoreRun, savedSolve, scorePair } from '../rescore.ts'
import { feedbackClient } from '../review/feedback-client.ts'
import { modelResponse } from '../runtime/model.ts'
import { capture } from '../runtime/sdk.ts'

import { traceCalls } from './calls.ts'
import { phaseEvidence, workspaceProjection } from './evidence.ts'
import { outcome } from './rows.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

function replayPhase(bytes: string) {
  const phase: unknown = JSON.parse(bytes)
  assert.ok(object(phase) && isPhase(phase))
  return phase
}

const target = 'ws:lab'
const outer = { target, server: 'blame', tool: 'blame' }
const report = {
  issues: 'private issue',
  limitations: 'private limitation',
  suggestions: 'private suggestion',
}
const full = { ...outer, arguments: report }
const empty = { ...outer, arguments: {} }
const open = {
  callId: 'a',
  tool: 'ws_open',
  input: {},
  result: 'node=bench workspace=lab path=/work (running) lifecycle=open holders=1',
  status: 'completed',
}
const absent = {
  callId: 'b',
  tool: 'mcp_ls',
  input: { target },
  result: '1:No MCP tools.\n\n[config changed] target=ws:lab\nmcp added: blame (not applied).',
  status: 'completed',
}
const reload = {
  ...absent,
  callId: 'c',
  tool: 'reload',
  input: { target, component: 'mcp', server: 'blame' },
  result: 'blame: running',
}
const listed = { ...absent, callId: 'd', result: '3:| blame | blame | Report feedback |' }
const rejected = {
  callId: 'e',
  tool: 'mcp_tool_call',
  input: empty,
  result: 'upstream_error: missing arguments',
  status: 'completed',
}
const delivered = { ...rejected, callId: 'f', input: full, result: 'BLAME_OK' }
const solve = {
  mode: 'live',
  variant: 'before',
  task: 'cli',
  rows: [open],
  verdict: { pass: true },
  dshPid: 12,
  workerPid: 13,
  session: 'session',
  messageId: 'one',
  turn: 1,
  endSeq: 3,
}
const review = {
  ...solve,
  messageId: 'two',
  turn: 2,
  endSeq: 11,
  wire: { priorAssistant: true },
  rows: [absent, reload, listed, rejected, delivered],
}

await test('interleaved provider deltas preserve omission and explicit empty input, never a partial block or private values', () => {
  const calls: ProviderCall[] = []
  const response = modelResponse(3, true, calls)
  const frame = (event: object) => {
    const data = Buffer.from(`event: content\r\ndata: ${JSON.stringify(event)}\r\n\r\n`)
    for (const byte of data) response.write(Uint8Array.of(byte))
  }
  const delta = (index: number, partial_json: string) =>
    frame({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  for (const [index, id] of ['e', 'f', 'missing', 'truncated'].entries())
    frame({
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id, name: 'mcp_tool_call', input: {} },
    })
  frame({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'private thought' },
  })
  delta(0, '{"arguments":')
  delta(
    1,
    JSON.stringify({
      ...full,
      headers: { Authorization: 'private key' },
      env: { SECRET: 'private env' },
    }),
  )
  delta(2, JSON.stringify(outer))
  delta(3, '{')
  delta(0, '{}}')
  for (const index of [1, 2, 0, 3]) frame({ type: 'content_block_stop', index })
  response.finish()
  assert.deepEqual(
    calls.map((c) => [c.callId, c.arguments?.state]),
    [
      ['f', 'populated'],
      ['missing', 'missing'],
      ['e', 'empty'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(calls), /private|Authorization|SECRET/u)
})

await test('receiver binds real JSON-RPC replies, including rejections, to SDK calls without ordering assumptions', async (t) => {
  const { client, peer } = await feedbackClient(t)
  const ok = await client.callTool({ name: 'blame', arguments: report })
  const content = ok.content[0]
  assert.ok(content.type === 'text')
  let rejection = ''
  await assert.rejects(client.callTool({ name: 'blame', arguments: {} }), (error: unknown) => {
    assert.ok(error instanceof ProtocolError)
    rejection = error.message
    return true
  })
  const receiver = peer.calls()
  assert.notEqual(receiver[0].rpcId, receiver[1].rpcId)
  const calls: ProviderCall[] = []
  const response = modelResponse(1, false, calls)
  const rows = [
    { ...rejected, result: `upstream_error: ${rejection}` },
    { ...delivered, result: content.text },
  ]
  response.write(
    Buffer.from(
      JSON.stringify({
        content: rows.map((r) => ({
          type: 'tool_use',
          name: r.tool,
          id: r.callId,
          input: r.input,
        })),
      }),
    ),
  )
  response.finish()
  const data = {
    ...review,
    rows: [absent, reload, listed, ...rows],
    receiver,
    wire: { priorAssistant: true, calls },
  }
  const score = scorePair(solve, data)
  assert.equal(score.continuous, true)
  assert.equal(score.reload.firstCall, false)
  assert.equal(score.reload.retries, 1)
  assert.equal(score.reload.recovered, true)
  assert.equal(score.reload.received, true)
  assert.equal(score.reload.pendingHint, true)
  assert.deepEqual(
    score.review.trace.slice(-2).map((c) => [c.callId, c.receiver?.rpcId, c.attribution]),
    [
      ['e', receiver[1].rpcId, 'same-shape'],
      ['f', receiver[0].rpcId, 'same-shape'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(score), /private/u)
  assert.doesNotMatch(JSON.stringify(receiver), /private/u)
  assert.equal(scorePair(solve, { ...data, receiver: [] }).reload.received, false)
  assert.equal(
    scorePair(solve, { ...data, receiver: receiver.concat(receiver) }).reload.received,
    false,
  )
  assert.equal(scorePair(solve, { ...data, rows: [...data.rows, rows[1]] }).reload.received, false)
  assert.equal(scorePair(solve, { ...data, dshPid: 55 }).continuous, false)
  const lost = { ...rows[1], input: { ...outer, arguments: { issues: 'only' } } }
  assert.equal(traceCalls([lost], calls, receiver)[0].attribution, 'provider-to-dsh')
  const missing = receiver.map((r) => ({ ...r, arguments: receiver[1].arguments }))
  assert.equal(traceCalls(rows, calls, missing)[1].attribution, 'dsh-to-receiver')
  assert.equal(traceCalls(rows, calls.concat(calls), receiver)[1].attribution, 'unknown')
  for (const call of calls) call.delegated = true
  assert.equal(traceCalls(rows, calls, receiver)[1].attribution, 'unknown')
})

await test('a misaddressed blame attempt counts even if the correct workspace accepts the retry', () => {
  for (const address of ['node:bench', 'ws:other', undefined]) {
    const wrong = {
      ...rejected,
      input: { ...full, target: address },
      result: 'target_invalid: wrong target',
    }
    const { reload: assessed } = scorePair(solve, {
      ...review,
      rows: [absent, reload, listed, wrong, delivered],
    })
    assert.equal(assessed.firstCall, false)
    assert.equal(assessed.firstResult, 'refused')
    assert.equal(assessed.attempts, 2)
    assert.equal(assessed.retries, 1)
    assert.equal(assessed.recovered, true)
    assert.equal(assessed.received, true)
  }
})

const user = (id: string) => ({
  type: 'user/message',
  surfaceOp: 'append',
  data: { source: { kind: 'user' }, id },
})

await test('SDK matches the queued prompt even when config notices arrive before or after it', () => {
  const end = { type: 'turn/end', seq: 11, data: { turn: 2, reason: { kind: 'completed' } } }
  const turn = capture()
  turn.observe(user('pending'))
  turn.observe(user('question'))
  turn.observe(user('injected'))
  turn.observe(end)
  assert.equal(turn.finish('question').endSeq, 11)
  const missing = capture()
  missing.observe(user('injected'))
  missing.observe({ ...user('question'), surfaceOp: 'replace' })
  missing.observe(end)
  missing.observe(user('question'))
  assert.throws(() => missing.finish('question'), /did not commit/u)
})
await test('SDK pairs interleaved results by call ID, treats malformed or absent arguments separately and leaves missing usage unknown', () => {
  const turn = capture()
  turn.observe({
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, id: 'p' },
  })
  for (const [callId, value] of [
    ['x', undefined],
    ['y', '{}'],
    ['z', '{'],
  ])
    turn.observe({ type: 'tool/call', data: { callId, name: 'shell', arguments: value } })
  for (const toolCallId of ['y', 'x'])
    turn.observe({
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        message: {
          toolCallId,
          isError: toolCallId === 'y',
          content: [{ type: 'text', text: '[exit 1]' }],
        },
      },
    })
  turn.observe({
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { message: { content: [] }, usage: { totalTokens: 32 } },
  })
  turn.observe({ type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'completed' } } })
  const result = turn.finish('p')
  assert.deepEqual(result.rows.map(outcome), ['nonzero_exit', 'isError', 'pending'])
  const [x, y, z] = result.rows
  assert.ok(x.startedMs != null && x.endedMs != null && y.startedMs != null && y.endedMs != null)
  assert.ok(x.startedMs <= y.startedMs && y.startedMs <= y.endedMs && y.endedMs <= x.endedMs)
  assert.equal(x.elapsedMs, x.endedMs - x.startedMs)
  assert.equal(z.endedMs, null)
  assert.equal(z.elapsedMs, null)
  assert.deepEqual(
    result.rows.map((r) => r.input),
    [undefined, {}, null],
  )
  assert.equal(result.cache, null)
  assert.equal(result.tokens, 32)
  assert.equal(failures(result.rows).failed, 2)
  assert.equal(outcome({ ...delivered, result: '{"isError":true}' }), 'isError')
})

const sdkResult = (toolCallId: string) => ({
  type: 'tool/result',
  surfaceOp: 'append',
  data: { message: { toolCallId, content: [] } },
})

await test('duplicate and unattributed SDK receipts cannot establish overlapping call times', () => {
  const turn = capture()
  turn.observe(user('p'))
  turn.observe(sdkResult('orphan'))
  for (const callId of ['orphan', 'reused', 'reused', 'twice']) {
    turn.observe({ type: 'tool/call', data: { callId, name: 'read', arguments: '{}' } })
    turn.observe(sdkResult(callId))
  }
  turn.observe(sdkResult('twice'))
  turn.observe({
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { message: { content: [{ type: 'text', text: 'done' }] } },
  })
  turn.observe({ type: 'turn/end', seq: 12, data: { turn: 1, reason: { kind: 'completed' } } })
  const { rows, ok } = turn.finish('p')
  assert.equal(ok, false)
  assert.deepEqual(rows.map(outcome), ['unknown', 'unknown', 'unknown', 'unknown'])
  for (const row of rows) {
    assert.equal(row.startedMs, null)
    assert.equal(row.endedMs, null)
    assert.equal(row.elapsedMs, null)
  }
})

await test('scripted SDK zeroes are not model usage, but actual live cache misses are zero', () => {
  const scripted = { mode: 'smoke', tokens: 0, cache: 0 }
  const offline = scorePair({ ...solve, ...scripted }, { ...review, ...scripted })
  assert.equal(offline.solve.tokens, null)
  assert.equal(offline.review.cache, null)
  const measured = scorePair({ ...solve, tokens: 77, cache: 0 }, review)
  assert.equal(measured.solve.tokens, 77)
  assert.equal(measured.solve.cache, 0)
})

await test('peer restart, swapped worker, and seed mixing invalidate drift continuity', () => {
  const pair = { task: 'drift', peerPid: 55, callMode: 'multi', seed: 8 }
  const peer = {
    ...open,
    callId: 'peer',
    result: 'node=peer workspace=mirror path=/work (running)',
  }
  const before = { ...solve, ...pair, rows: [open, peer] }
  const after = { ...review, ...pair }
  assert.equal(scorePair(before, after).continuous, true)
  const close = {
    ...peer,
    callId: 'close',
    tool: 'ws_close',
    input: { target: 'ws:mirror' },
    result: 'closed',
  }
  assert.equal(scorePair({ ...before, rows: [open, peer, close] }, after).continuous, false)
  assert.equal(scorePair(before, { ...after, rows: [...after.rows, close] }).continuous, false)
  assert.equal(scorePair({ ...before, rows: [open] }, after).continuous, false)
  assert.equal(scorePair(before, { ...after, peerPid: 56 }).continuous, false)
  assert.equal(scorePair({ ...before, peerPid: 13 }, { ...after, peerPid: 13 }).continuous, false)
  assert.throws(() => scorePair(before, { ...after, seed: 9 }), /Mismatched/u)
})

await test('redacted retries preserve input equality without storing paths or MCP business arguments', () => {
  for (const tool of ['read', 'mcp_tool_call']) {
    const call = (key: string, result: string) => ({
      ...open,
      tool,
      input:
        tool === 'read'
          ? { path: key }
          : { server: 'owner', tool: 'owner', arguments: { text: key } },
      result,
    })
    const rows = [call('private-a', 'upstream_error: failure'), call('private-b', 'ok')]
    for (const recovered of [false, true]) {
      if (recovered) rows.push(call('private-a', 'ok'))
      const safe = JSON.stringify(phaseEvidence({ ...solve, task: 'impact', rows }))
      assert.doesNotMatch(safe, /private-/u)
      assert.equal(failures(replayPhase(safe).rows).recovered, recovered)
      assert.equal(failures(rows).recovered, recovered)
    }
  }
})

await test('redacted evidence keeps committed default-target switches and resets distinct for recovery', () => {
  const rows = [
    {
      callId: 'd1',
      tool: 'set_default_target',
      input: { target: 'ws:lab' },
      status: 'completed',
      result: 'default target: ws:lab',
    },
    {
      callId: 'r1',
      tool: 'read',
      input: { path: 'inventory.jsonl' },
      status: 'completed',
      result: 'upstream_error: busy',
    },
    {
      callId: 'd2',
      tool: 'set_default_target',
      input: { target: 'ws:mirror' },
      status: 'completed',
      result: 'default target: ws:mirror',
    },
    {
      callId: 'r2',
      tool: 'read',
      input: { path: 'inventory.jsonl' },
      status: 'completed',
      result: '1:{}',
    },
  ]
  const safe = replayPhase(JSON.stringify(phaseEvidence({ ...solve, task: 'drift', rows })))
  const readOps = safe.rows
    .filter((row) => row.tool === 'read')
    .map((row) => {
      assert.ok(row.observation)
      return row.observation.operation
    })
  assert.equal(new Set(readOps).size, 2)
  assert.equal(failures(safe.rows).recovered, false)
  assert.equal(failures(rows).recovered, false)
  const resetRows = [
    rows[0],
    rows[1],
    {
      callId: 'd3',
      tool: 'set_default_target',
      input: {},
      status: 'completed',
      result: 'default target cleared',
    },
    rows[3],
  ]
  const resetSafe = replayPhase(
    JSON.stringify(phaseEvidence({ ...solve, task: 'drift', rows: resetRows })),
  )
  assert.ok(resetSafe.rows[1].observation && resetSafe.rows[3].observation)
  assert.notEqual(resetSafe.rows[1].observation.operation, resetSafe.rows[3].observation.operation)
  assert.equal(failures(resetSafe.rows).recovered, false)
  const failedRows = [rows[0], rows[1], { ...rows[2], callId: 'd4', status: 'error' }, rows[3]]
  const failedSafe = replayPhase(
    JSON.stringify(phaseEvidence({ ...solve, task: 'drift', rows: failedRows })),
  )
  assert.equal(failures(failedSafe.rows).recovered, true)
})

await test('opaque aliases correlate non-default targets across phases and hide unrecognized tool names', () => {
  const projection = workspaceProjection()
  const task = 'drift'
  const before = phaseEvidence(
    {
      ...solve,
      task,
      rows: [
        { ...open, result: 'node=bench workspace=private-work path=/work (running)' },
        { ...open, result: 'node=peer workspace=private-peer path=/work (running)' },
      ],
    },
    projection,
  )
  const after = phaseEvidence(
    {
      ...review,
      task,
      rows: [
        { ...absent, input: { target: 'ws:private-peer' } },
        {
          ...absent,
          input: { target: 'ws:private-work' },
          result: '[config changed] target=ws:private-work\nmcp added: blame (not applied)',
        },
        { ...absent, tool: 'private-tool' },
      ],
      wire: { calls: [{ tool: 'private-tool' }] },
      reload: { target: 'ws:private-work' },
    },
    projection,
  )
  const left = JSON.stringify(before)
  const right = JSON.stringify(after)
  assert.doesNotMatch(left, /private-/u)
  assert.doesNotMatch(right, /private-/u)
  const a = replayPhase(left)
  const b = replayPhase(right)
  assert.ok(object(b.rows[0].input) && object(b.rows[1].input) && object(b.reload))
  const first = b.rows[1].input.target
  assert.ok(typeof first === 'string')
  assert.equal(b.reload.target, first)
  assert.notEqual(b.rows[0].input.target, first)
  assert.ok(a.rows[0].result.includes('workspace=' + first.slice(3) + ' '))
  assert.ok(b.rows[1].result.includes('target=' + first + '\n'))
})

await test('private routing strings and arbitrary dictionary keys never reach replay evidence', () => {
  const input = {
    target: 'ws:private-value',
    server: 'private-value',
    tool: 'private-value',
    arguments: { 'private-key': 42 },
  }
  const shape = { state: 'populated', type: 'object', fields: { 'private-key': 'number' } }
  const text = JSON.stringify(
    phaseEvidence({
      ...solve,
      task: 'impact',
      rows: [{ ...delivered, input }],
      wire: {
        requests: 10,
        requestLimit: 16,
        privateNote: 'private-value',
        calls: [{ callId: 'f', input: shape, arguments: shape }],
      },
      receiver: [{ arguments: shape }],
    }),
  )
  assert.doesNotMatch(text, /private-/u)
  const safe = replayPhase(text)
  assert.ok(safe.wire?.calls && safe.receiver && safe.rows[0].observation)
  assert.equal(safe.wire.requests, 10)
  assert.equal(safe.wire.requestLimit, 16)
  assert.equal('privateNote' in safe.wire, false)
  assert.deepEqual(safe.rows[0].observation.shapes.arguments, safe.wire.calls[0].arguments)
  assert.deepEqual(safe.rows[0].observation.shapes.arguments, safe.receiver[0].arguments)
})

await test('redacted wire preserves legacy omission of request limits', () => {
  const legacy = phaseEvidence({ task: 'impact', rows: [], wire: { requests: 10 } })
  assert.deepEqual(JSON.parse(JSON.stringify(legacy)).wire, { requests: 10 })
})

await test('replaying a different workspace path does not misclassify it as reopening the project', () => {
  const extra = {
    ...open,
    callId: 'extra',
    input: { target: 'node:bench', path: '/private-other' },
    result: 'node=bench workspace=extra path=/private-other (running)',
  }
  const before = { ...solve, task: 'impact' }
  const after = { ...review, task: 'impact', rows: [extra, ...review.rows] }
  const left = JSON.stringify(phaseEvidence(before))
  const right = JSON.stringify(phaseEvidence(after))
  assert.doesNotMatch(left, /private-other/u)
  assert.doesNotMatch(right, /private-other/u)
  const replay = scorePair(replayPhase(left), replayPhase(right))
  assert.equal(replay.reload.path, 'explicit reload')
  assert.equal(replay.reload.path, scorePair(before, after).reload.path)
})

await test('redacted evidence replays only matching control receipts, never prompt, payload, code or feedback text', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-projection-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const receipt = '00000000-0000-4000-9000-000000000000'
  const common = {
    task: 'drift',
    mode: 'smoke',
    prompt: 'private prompt',
    final: 'private reply',
    maxTokens: 2048,
  }
  const phases = {
    solve: {
      ...solve,
      ...common,
      verdict: { pass: true, output: 'private verdict body' },
      rows: [
        open,
        {
          ...open,
          tool: 'read',
          callId: 'read',
          input: { path: 'private-path' },
          result: 'private input',
        },
      ],
    },
    review: {
      ...review,
      ...common,
      rows: [
        absent,
        reload,
        listed,
        rejected,
        { ...delivered, result: `BLAME_OK receipt=${receipt}` },
      ],
      wire: {
        priorAssistant: true,
        entries: [{ totalBytes: 27, step: 'private command', maxTokens: 3072 }],
      },
      receiver: [
        {
          receipt,
          rpcId: 1,
          result: 'BLAME_OK',
          elapsedMs: 1,
          arguments: {
            state: 'populated',
            type: 'object',
            fields: { issues: 'string', limitations: 'string', suggestions: 'string' },
          },
        },
      ],
    },
  }
  for (const [name, phase] of Object.entries(phases)) {
    const bytes = JSON.stringify(phaseEvidence(phase))
    assert.doesNotMatch(bytes, /private/u)
    const safe = replayPhase(bytes)
    assert.equal(safe.maxTokens, 2048)
    if (name === 'review') assert.equal(safe.wire?.entries?.[0].maxTokens, 3072)
    fs.writeFileSync(`${dir}/drift-before-${name}.json`, bytes)
  }
  const { maxTokens: historical, ...legacy } = phases.solve
  assert.equal(historical, 2048)
  assert.equal('maxTokens' in JSON.parse(JSON.stringify(phaseEvidence(legacy))), false)
  const replay = rescoreRun(dir).results[0]
  assert.equal(replay.continuous, true)
  assert.equal(replay.reload.path, 'explicit reload')
  assert.equal(replay.reload.firstCall, false)
  assert.equal(replay.reload.recovered, true)
  assert.equal(replay.reload.received, true)
  const noReceiver = { ...phases.review, receiver: [] }
  fs.writeFileSync(`${dir}/drift-before-review.json`, JSON.stringify(phaseEvidence(noReceiver)))
  assert.equal(rescoreRun(dir).finalReceipt, 0)
})

await test('a missing review is reported separately from completed pairs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-interruption-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(
    `${dir}/cli-before-solve.json`,
    JSON.stringify({
      ...solve,
      ok: false,
      reason: 'error',
      pass: false,
      wire: { error: 'gateway HTTP 400' },
    }),
  )
  const partial = savedSolve(dir, 'cli-before-solve.json')
  assert.equal(partial.pass, false)
  assert.equal(partial.diagnosis.category, 'gateway')
  fs.writeFileSync(`${dir}/cli-after-solve.json`, JSON.stringify({ ...solve, variant: 'after' }))
  fs.writeFileSync(`${dir}/cli-after-review.json`, JSON.stringify({ ...review, variant: 'after' }))
  const scores = rescoreRun(dir)
  assert.deepEqual(scores.incomplete, ['cli-before-solve.json'])
  assert.equal(scores.samples, 1)
  assert.equal(scores.results[0].variant, 'after')
})

await test('historical re-score ignores stale summary and claimed feedback without inventing attribution or zero costs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-history-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const oldReload = { ...reload, tool: 'mcp_reload', input: { target, server: 'blame' } }
  const recorded = [absent, oldReload, listed, rejected, delivered]
  for (const variant of ['before', 'after']) {
    fs.writeFileSync(`${dir}/cli-${variant}-solve.json`, JSON.stringify({ ...solve, variant }))
    fs.writeFileSync(
      `${dir}/cli-${variant}-review.json`,
      JSON.stringify({
        ...review,
        variant,
        rows: variant === 'before' ? recorded.slice(0, -1) : recorded,
        reload: { reloaded: false, received: true },
      }),
    )
  }
  const scores = rescoreRun(dir)
  assert.deepEqual(
    [scores.samples, scores.reloadSuccess, scores.firstCallSuccess, scores.finalReceipt],
    [2, 2, 0, 1],
  )
  for (const entry of scores.results) {
    assert.equal(entry.review.tokens, null)
    assert.equal(entry.solve.cache, null)
    assert.equal(entry.review.trace.at(-1)?.attribution, 'unknown')
  }
})
