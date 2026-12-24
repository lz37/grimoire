import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readNdjson } from 'e2e/harness/events'

import { createTranscript } from './transcript.ts'

await test('an interrupted review leaves a private, readable transcript without a final flush', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-transcript-'))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const file = path.join(out, 'transcripts', 'impact-after.jsonl')
  const journal = createTranscript('parent', file)
  journal.append('solve', {
    method: 'session.event',
    params: {
      sessionId: 'parent',
      event: { type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind: 'completed' } } },
    },
  })
  const args = JSON.stringify({ code: 'const ws = target("ws:lab")\nawait ws.glob("*")' })
  journal.append('review', {
    method: 'session.event',
    params: {
      sessionId: 'child',
      event: {
        type: 'tool/call',
        seq: 8,
        data: { turn: 1, step: 1, callId: 'c', name: 'code_mode', arguments: args },
      },
    },
  })
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.throws(() => createTranscript('another', file), { code: 'EEXIST' })
  const rows = readNdjson<Record<string, unknown>>(file)
  assert.deepEqual(
    rows.map(({ phase, sessionId, type }) => [phase, sessionId, type]),
    [
      ['solve', 'parent', 'turn/end'],
      ['review', 'child', 'tool/call'],
    ],
  )
  assert.equal(rows[1].arguments, args)
})
