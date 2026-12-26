import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { session } from '../runtime/sdk.ts'

import type { TestContext } from 'node:test'

interface CompactFixture {
  readonly eventsBeforeAck?: boolean
  readonly result?: 'error' | 'prompt'
  readonly end?: {
    readonly compactionId?: string
    readonly sourceCommandId?: string
    readonly error?: string
  }
}

// A private stdio peer controls frame order without a model, node, or listening port.
const protocol = String.raw`
const { createInterface } = require('node:readline')
const lines = createInterface({ input: process.stdin })
let seq = 0
let turn = 0
let sessionId
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
  const reply = (result) => send({ id, result })
  const event = (type, data, surfaceOp) => send({
    method: 'session.event',
    params: { sessionId, event: { type, seq: ++seq, data, surfaceOp } },
  })
  switch (method) {
    case 'initialize':
    case 'session/wait':
      reply({})
      break
    case 'session/prompt': {
      sessionId = params.sessionId
      const messageId = String(++turn)
      reply({ messageId })
      event('user/message', { id: messageId, source: { kind: 'user' } }, 'append')
      event('assistant/message', { message: { content: [{ type: 'text', text: 'Answer' }] } }, 'append')
      event('turn/end', { turn, reason: { kind: 'completed' } })
      break
    }
    case 'session/query': {
      const [block] = params.contentBlocks
      if (params.sessionId !== sessionId || params.contentBlocks.length !== 1 ||
          block.type !== 'text' || block.text !== '/compact') {
        throw new Error('Unexpected native command input')
      }
      if (fixture.result === 'prompt') {
        reply({ kind: 'prompt', messageId: 'unmounted' })
        break
      }
      const commandId = 'query-1'
      const kind = fixture.result ?? 'success'
      const result = { kind: 'command', execution: { commandId, result: { kind } } }
      const lifecycle = { compactionId: 'compact-1', sourceCommandId: commandId }
      if (!fixture.eventsBeforeAck) reply(result)
      event('compaction/start', lifecycle)
      event('compaction/end', { ...lifecycle, ...fixture.end })
      if (fixture.eventsBeforeAck) reply(result)
      send({ method: 'session.query.completed', params: { sessionId, commandId } })
      break
    }
    case 'shutdown':
      reply({})
      lines.close()
      process.stdin.destroy()
      break
    default:
      throw new Error('Unexpected SDK method')
  }
})
`

function compactSession(t: TestContext, fixture: CompactFixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-compact-sdk-'))
  const bin = path.join(dir, 'sdk.cjs')
  fs.mkdirSync(path.join(dir, 'home'))
  fs.writeFileSync(
    bin,
    `#!${process.execPath}\nconst fixture = ${JSON.stringify(fixture)}\n${protocol}`,
    { mode: 0o700 },
  )
  const previous = process.env.DSH_BIN
  process.env.DSH_BIN = bin
  try {
    const sdk = session(
      dir,
      { token: 'local-test', maxTokens: 256 },
      { live: false, model: 'fixture', transcript: path.join(dir, 'events.jsonl') },
    )
    t.after(async () => {
      try {
        await sdk.close()
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
    return sdk
  } finally {
    if (previous === undefined) delete process.env.DSH_BIN
    else process.env.DSH_BIN = previous
  }
}

await test(
  'compact waits for native compaction before the next prompt',
  { timeout: 5000 },
  async (t) => {
    for (const eventsBeforeAck of [true, false]) {
      // oxlint-disable-next-line no-await-in-loop -- Run ordered protocol variants one at a time
      await t.test(
        eventsBeforeAck ? 'events before acknowledgement' : 'events after acknowledgement',
        async (subtest) => {
          const sdk = compactSession(subtest, { eventsBeforeAck })
          const before = await sdk.prompt('Before compaction')
          const result = await sdk.compact()
          assert.equal(result.commandId, 'query-1')
          assert.equal(result.compactionEnd, true)
          const after = await sdk.prompt('After compaction')
          assert.equal(after.session, before.session)
          assert(after.ok && after.endSeq > before.endSeq)
        },
      )
    }
  },
)

const rejections: readonly { name: string; fixture: CompactFixture; message: RegExp }[] = [
  {
    name: 'unmounted command',
    fixture: { result: 'prompt' },
    message: /native command is unavailable/u,
  },
  {
    name: 'failed settlement despite matching events',
    fixture: { result: 'error' },
    message: /SDK \/compact command failed/u,
  },
  {
    name: 'unrelated command',
    fixture: { end: { sourceCommandId: 'other-command' } },
    message: /did not complete a matching compaction/u,
  },
  {
    name: 'unrelated compaction',
    fixture: { end: { compactionId: 'other-compaction' } },
    message: /did not complete a matching compaction/u,
  },
  {
    name: 'failed compaction',
    fixture: { end: { error: 'failed' } },
    message: /did not complete a matching compaction/u,
  },
]

await test(
  'compact rejects non-native or unsuccessful compaction',
  { timeout: 5000 },
  async (t) => {
    for (const { name, fixture, message } of rejections) {
      // oxlint-disable-next-line no-await-in-loop -- Run ordered rejection fixtures one at a time
      await t.test(name, async (subtest) => {
        const sdk = compactSession(subtest, fixture)
        await sdk.prompt('Before compaction')
        await assert.rejects(sdk.compact(), message)
      })
    }
  },
)
