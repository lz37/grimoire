import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client'
import { shape } from 'e2e/harness/arguments'

import { traceCalls } from '../trace/calls.ts'

import { serveReceiver } from './blame.ts'
import { feedbackClient } from './feedback-client.ts'
import { feedback } from './handoff.ts'

const args = { issues: 'none', limitations: 'unclear workdir', suggestions: 'show the root' }

function checkProtocol(mode: 'auto' | 'legacy') {
  return test(`only the post-task tool accepts a complete report (${mode})`, async (t) => {
    const { client, peer } = await feedbackClient(t, mode)
    const list = await client.listTools()
    assert.deepEqual(
      list.tools.map((tool) => tool.name),
      ['blame'],
    )
    assert.deepEqual(list.tools[0].inputSchema.required, Object.keys(args))
    const invalid = [
      { name: 'other', arguments: args },
      { name: 'blame', arguments: { ...args, issues: ' ' } },
      { name: 'blame', arguments: { issues: 'none' } },
      { name: 'blame', arguments: { ...args, extra: 1 } },
      { name: 'blame', arguments: { ...args, issues: 'x'.repeat(501) } },
    ]
    await Promise.all(
      invalid.map((input) =>
        assert.rejects(client.callTool(input), (error: unknown) => {
          assert.ok(error instanceof ProtocolError)
          assert.equal(error.code, ProtocolErrorCode.InvalidParams)
          assert.match(error.message, /receipt=[\da-f-]{36}/u)
          return true
        }),
      ),
    )
    const success = await client.callTool({ name: 'blame', arguments: args })
    const receipts = peer.calls()
    assert.equal(receipts.length, invalid.length + 1)
    assert.equal(new Set(receipts.map((c) => c.receipt)).size, receipts.length)
    assert.ok(receipts.slice(0, -1).every((call) => call.result === 'rejected'))
    const delivered = receipts.at(-1)
    assert.equal(delivered?.result, 'BLAME_OK')
    assert.deepEqual(delivered.arguments, shape(args))
    const result = `BLAME_OK receipt=${delivered.receipt}`
    assert.deepEqual(success.content, [{ type: 'text', text: result }])
    const row = {
      callId: 'feedback',
      tool: 'mcp_tool_call',
      input: { server: 'blame', tool: 'blame', arguments: args },
      status: 'completed',
      result,
    }
    const grade = (change: Partial<typeof row>) => {
      const rows = [{ ...row, ...change }]
      return feedback(rows, traceCalls(rows, [], receipts))
    }
    assert.deepEqual(grade({}), args)
    assert.equal(grade({ status: 'failed' }), null)
    assert.equal(grade({ result: 'error' }), null)
    assert.equal(grade({ tool: 'shell' }), null)
  })
}

await checkProtocol('auto')
await checkProtocol('legacy')

await test('oversized and idle connections cannot corrupt receipts or block shutdown', async (t) => {
  const { client, peer } = await feedbackClient(t)
  assert.equal(fs.statSync(peer.socketPath).mode & 0o777, 0o600)
  const oversized = net.connect(peer.socketPath)
  await once(oversized, 'connect')
  const closed = Promise.withResolvers<void>()
  oversized.once('close', () => closed.resolve())
  oversized.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') closed.reject(error)
  })
  oversized.write('x'.repeat(70_000))
  await closed.promise
  await client.callTool({ name: 'blame', arguments: args })
  assert.deepEqual(
    peer.calls().map((call) => call.result),
    ['BLAME_OK'],
  )
  const idle = net.connect(peer.socketPath)
  await once(idle, 'connect')
  const disconnected = once(idle, 'close')
  await peer.close()
  await disconnected
  assert.equal(fs.lstatSync(peer.socketPath, { throwIfNoEntry: false }), undefined)
})

await test('the host ignores a replaced node journal and refuses an occupied socket', async (t) => {
  const { dir, client, peer } = await feedbackClient(t)
  const node = path.join(dir, 'node')
  fs.mkdirSync(node)
  const outside = path.join(dir, 'outside')
  const journal =
    JSON.stringify({
      receipt: '00000000-0000-4000-8000-000000000000',
      rpcId: 99,
      arguments: shape(args),
      result: 'BLAME_OK',
      elapsedMs: 1,
    }) + '\n'
  fs.writeFileSync(outside, journal)
  const replaced = path.join(node, 'receipts.ndjson')
  fs.symlinkSync(outside, replaced)
  assert.deepEqual(peer.calls(), [])
  await client.callTool({ name: 'blame', arguments: args })
  const calls = peer.calls()
  assert.equal(calls.length, 1)
  assert.notEqual(calls[0].receipt, '00000000-0000-4000-8000-000000000000')
  assert.deepEqual(calls[0].arguments, shape(args))
  assert.equal(fs.readFileSync(outside, 'utf8'), journal)
  assert.equal(fs.readlinkSync(replaced), outside)
  await assert.rejects(serveReceiver(outside), /EADDRINUSE/)
  assert.equal(fs.readFileSync(outside, 'utf8'), journal)
})
