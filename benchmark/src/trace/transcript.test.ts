import assert from 'node:assert/strict'
import test from 'node:test'

import { transcriptEvent } from './transcript.ts'

function sessionEvent(sessionId: string, event: Record<string, unknown>) {
  return { jsonrpc: '2.0', method: 'session.event', params: { sessionId, event } }
}

function link(method: string) {
  return {
    jsonrpc: '2.0',
    method,
    params: { parentSessionId: 'parent', childSessionId: 'child', profile: 'private-profile' },
  }
}

await test('interleaved sessions retain independent calls with the same ID and the complete results', () => {
  const code = '{"code":"return await target(\\"ws:lab\\").fs.readFile({path: \\"note.txt\\"})"}'
  const malformed = '{"command":"sh ./read-note.sh"'
  const body = 'Error: script could not read note.txt\n[exit 1]\n\tline 2\n'
  const coordinates = { seq: 0, time: 120, turn: 1, step: 1 }
  const { seq, time, turn, step } = coordinates
  const parent = { sessionId: 'parent', ...coordinates }
  const child = { sessionId: 'child', ...coordinates }
  const call = { callId: 'reused', name: 'code_mode', arguments: code }
  const childCall = { ...call, name: 'shell', arguments: malformed }
  const result = (text: string, isError?: boolean) => ({
    type: 'tool/result',
    surfaceOp: 'append',
    seq: 1,
    time: 121,
    data: {
      turn,
      step,
      error: { message: 'internal exception' },
      meta: { environment: 'private' },
      message: {
        toolCallId: 'reused',
        isError,
        content: [{ type: 'text', text, signature: 'private' }],
      },
    },
  })
  const frames = [
    link('subagent.started'),
    sessionEvent('parent', {
      type: 'tool/call',
      seq,
      time,
      data: { turn, step, ...call, headers: { authorization: 'private' } },
    }),
    sessionEvent('child', { type: 'tool/call', seq, time, data: { turn, step, ...childCall } }),
    sessionEvent('child', result(body, true)),
    sessionEvent('parent', result('note read successfully')),
    link('subagent.finished'),
  ]
  assert.deepEqual(frames.map(transcriptEvent), [
    { type: 'subagent.started', parentSessionId: 'parent', childSessionId: 'child' },
    { ...parent, type: 'tool/call', ...call },
    { ...child, type: 'tool/call', ...childCall },
    {
      ...child,
      seq: 1,
      time: 121,
      type: 'tool/result',
      callId: 'reused',
      isError: true,
      content: [{ type: 'text', text: body }],
    },
    {
      ...parent,
      seq: 1,
      time: 121,
      type: 'tool/result',
      callId: 'reused',
      isError: false,
      content: [{ type: 'text', text: 'note read successfully' }],
    },
    { type: 'subagent.finished', parentSessionId: 'parent', childSessionId: 'child' },
  ])
})

await test('appended user and assistant text preserve attribution, block order, and visible arguments only', () => {
  const text = { type: 'text', text: 'The child returned its closing message.\n' }
  for (const [source, attribution] of [
    [{ kind: 'user' }, { sourceKind: 'user' }],
    [
      { kind: 'subagent-settled', senderSessionId: 'child' },
      { sourceKind: 'subagent-settled', senderSessionId: 'child' },
    ],
  ]) {
    const frame = sessionEvent('parent', {
      type: 'user/message',
      surfaceOp: 'append',
      seq: 2,
      time: 122,
      data: {
        content: [
          { ...text, attachment: 'private' },
          { type: 'image', attachment: 'private' },
        ],
        source: { ...source, summary: 'private', stopReason: 'private' },
      },
    })
    assert.deepEqual(transcriptEvent(frame), {
      sessionId: 'parent',
      type: 'user/message',
      seq: 2,
      time: 122,
      content: [text],
      ...attribution,
    })
  }
  const call = {
    type: 'tool-call',
    id: 'c',
    name: 'code_mode',
    arguments: '{"code":"console.log(7)"}',
  }
  const finalText = { type: 'text', text: '\nDone.' }
  const frame = sessionEvent('child', {
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: 3,
    time: 123,
    data: {
      turn: 2,
      step: 0,
      usage: { totalTokens: 314 },
      stream: [{ type: 'text-chunks', texts: ['private raw stream'] }],
      message: {
        source: { kind: 'model', provider: 'private', replayState: { authorization: 'private' } },
        content: [
          { ...text, signature: 'private' },
          { type: 'reasoning', text: 'private thinking', signature: 'private' },
          { ...call, providerMetadata: { private: true } },
          { ...call, id: 'invalid', arguments: { headers: 'private' } },
          finalText,
        ],
      },
    },
  })
  assert.deepEqual(transcriptEvent(frame), {
    sessionId: 'child',
    type: 'assistant/message',
    seq: 3,
    time: 123,
    turn: 2,
    step: 0,
    content: [text, call, finalText],
  })
})

await test('turn boundaries retain finite reason codes and safe SDK failure facts only', () => {
  const base = { sessionId: 'parent', seq: 3, time: 124, turn: 2 }
  const event = (type: string, reason?: unknown) =>
    transcriptEvent(
      sessionEvent(base.sessionId, {
        type,
        seq: base.seq,
        time: base.time,
        data: { turn: base.turn, reason },
      }),
    )
  assert.deepEqual(event('turn/start'), { ...base, type: 'turn/start' })
  assert.deepEqual(
    event('turn/end', {
      kind: 'error',
      error: { code: 'HTTP_400', status: 400, message: 'private', headers: { auth: 'private' } },
    }),
    { ...base, type: 'turn/end', reason: 'error', sdkFailure: { code: 'HTTP_400', status: 400 } },
  )
  assert.deepEqual(
    event('turn/end', { kind: 'aborted', reason: { kind: 'hook', reason: 'private' } }),
    {
      ...base,
      type: 'turn/end',
      reason: 'aborted',
    },
  )
  assert.deepEqual(event('turn/end', { kind: 'private extension value' }), {
    ...base,
    type: 'turn/end',
    reason: 'unknown',
  })
})

await test('non-appended history, instructions, internal events and RPC errors emit no row', () => {
  const content = [{ type: 'text', text: 'private' }]
  const data = { content, message: { content, toolCallId: 'c' }, stream: [{ content }] }
  for (const type of ['user/message', 'assistant/message', 'tool/result']) {
    for (const surfaceOp of [undefined, { op: 'replace', startSeq: 1, endSeq: 2 }]) {
      assert.equal(transcriptEvent(sessionEvent('parent', { type, surfaceOp, data })), undefined)
    }
  }
  for (const type of [
    'system/message',
    'developer/message',
    'assistant/attempt',
    'assistant/stream',
  ]) {
    assert.equal(
      transcriptEvent(sessionEvent('parent', { type, surfaceOp: 'append', data })),
      undefined,
    )
  }
  assert.equal(transcriptEvent({ jsonrpc: '2.0', id: 1, error: { message: 'private' } }), undefined)
})
