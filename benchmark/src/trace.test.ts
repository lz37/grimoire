import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ProtocolError } from '@modelcontextprotocol/client'

import { feedbackClient } from './feedback-client.ts'
import { modelResponse } from './model.ts'
import { rescoreRun, scorePair } from './rescore.ts'
import { capture } from './sdk.ts'
import { outcome, traceCalls } from './trace.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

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
  tool: 'mcp_reload',
  input: { target, server: 'blame' },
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
  assert.deepEqual(
    result.rows.map((r) => r.input),
    [undefined, {}, null],
  )
  assert.equal(result.cache, null)
  assert.equal(result.tokens, 32)
  assert.equal(result.failed, 3)
  assert.equal(outcome({ ...delivered, result: '{"isError":true}' }), 'isError')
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

await test('historical re-score ignores stale summary and claimed feedback without inventing attribution or zero costs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-history-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const variant of ['before', 'after']) {
    fs.writeFileSync(`${dir}/cli-${variant}-solve.json`, JSON.stringify({ ...solve, variant }))
    fs.writeFileSync(
      `${dir}/cli-${variant}-review.json`,
      JSON.stringify({
        ...review,
        variant,
        rows: variant === 'before' ? review.rows.slice(0, -1) : review.rows,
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
