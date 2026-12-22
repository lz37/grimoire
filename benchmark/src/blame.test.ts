import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { feedback } from './score.ts'

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

await test('only the single post-task tool accepts a complete report', () => {
  const args = { issues: 'none', limitations: 'unclear workdir', suggestions: 'show the root' }
  const requests = [
    { method: 'initialize' },
    { method: 'tools/list' },
    ...[
      { name: 'other', arguments: args },
      { name: 'blame', arguments: { ...args, issues: ' ' } },
      { name: 'blame', arguments: { issues: 'none' } },
      { name: 'blame', arguments: { ...args, extra: 1 } },
      { name: 'blame', arguments: { ...args, issues: 'x'.repeat(501) } },
      { name: 'blame', arguments: args },
    ].map((params) => ({ method: 'tools/call', params })),
  ]
  const input =
    requests.map((r, id) => JSON.stringify({ jsonrpc: '2.0', id, ...r })).join('\n') + '\n'
  const out = execFileSync(process.execPath, [`${import.meta.dirname}/blame.ts`], {
    input,
    encoding: 'utf8',
    timeout: 3000,
  })
  const answers: unknown[] = out
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line))
  assert.equal(answers.length, requests.length)
  const list = answers[1]
  assert.ok(object(list) && object(list.result) && Array.isArray(list.result.tools))
  assert.deepEqual(
    list.result.tools.map((t: unknown) => object(t) && t.name),
    ['blame'],
  )
  for (const rejected of answers.slice(2, -1)) {
    assert.ok(object(rejected) && object(rejected.error))
    assert.equal(rejected.error.code, -32602)
  }
  const success = answers.at(-1)
  const receipt = 'BLAME_OK'
  assert.ok(object(success))
  assert.deepEqual(success.result, { content: [{ type: 'text', text: receipt }] })
  const row = {
    callId: 'feedback',
    tool: 'mcp_tool_call',
    input: { server: 'blame', tool: 'blame', arguments: args },
    status: 'completed',
    result: receipt,
  }
  assert.deepEqual(feedback([row]), args)
  assert.equal(feedback([{ ...row, status: 'failed' }]), null)
  assert.equal(feedback([{ ...row, result: 'error' }]), null)
  assert.equal(feedback([{ ...row, tool: 'shell' }]), null)
})
