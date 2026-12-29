import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { installFeedback, reloadEvidence } from './handoff.ts'

await test('review adds just blame without replacing existing MCPs or following an unsafe config', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-handoff-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const work = path.join(dir, 'work')
  fs.mkdirSync(work)
  const file = path.join(work, '.mcp.json')
  const outside = path.join(dir, 'outside')
  const initial = {
    note: 'keep',
    mcpServers: { desktop: { command: '/bin/other', args: ['mcp'] } },
  }
  fs.writeFileSync(outside, JSON.stringify(initial))
  fs.symlinkSync(outside, file)
  assert.throws(() => installFeedback({ dir, work }), /Unsafe/)
  assert.equal(fs.existsSync(`${dir}/updated.json`), false)
  fs.unlinkSync(file)
  fs.copyFileSync(outside, file)
  installFeedback({ dir, work })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    ...initial,
    mcpServers: {
      ...initial.mcpServers,
      blame: {
        command: '/runtime/bin/socat',
        args: ['STDIO', 'UNIX-CONNECT:/feedback/blame'],
      },
    },
  })
  assert.throws(() => installFeedback({ dir, work }), /preloaded/)
})

await test('a receipt alone cannot prove automatic discovery or in-place reload', () => {
  const target = 'ws:my-project'
  const entry = {
    callId: 'open',
    status: 'completed',
    tool: 'ws_open',
    input: { target: 'node:bench' },
    result: 'node=bench workspace=my-project path=/work (stopped) lifecycle=open holders=1',
  }
  const empty = {
    callId: 'before',
    status: 'completed',
    tool: 'mcp_ls',
    input: { target },
    result: '1:No MCP tools.',
  }
  const reload = {
    callId: 'reload',
    status: 'completed',
    tool: 'reload',
    input: { target, component: 'mcp', server: 'blame' },
    result: 'blame: running',
  }
  const listed = { ...empty, callId: 'after', result: '3:| blame | blame | Report feedback |' }
  const receipt = {
    callId: 'call',
    status: 'completed',
    tool: 'mcp_tool_call',
    input: {
      target,
      server: 'blame',
      tool: 'blame',
      arguments: { issues: 'none', limitations: 'none', suggestions: 'none' },
    },
    result: 'BLAME_OK',
  }
  const review = [empty, reload, listed, receipt]
  assert.equal(reloadEvidence([entry], review).path, 'explicit reload')
  assert.equal(reloadEvidence([entry], review).received, true)
  const badCall = { ...receipt, callId: 'rejected', result: 'upstream_error: invalid arguments' }
  const missing = reloadEvidence([entry], [empty, reload, listed, badCall])
  assert.equal(missing.path, 'explicit reload')
  assert.equal(missing.received, false)
  assert.equal(missing.attempts, 1)
  assert.equal(reloadEvidence([entry], [empty, reload, receipt]).path, 'unverified')
  const pending = { ...reload, callId: 'pending', result: '{"status":"pending","request":"r1"}' }
  assert.equal(reloadEvidence([entry], [empty, pending, listed, receipt]).reloaded, false)
  assert.equal(
    reloadEvidence([entry], [empty, pending, listed, reload, receipt]).path,
    'unverified',
  )
  for (const input of [
    { target, component: 'lsp', server: 'blame' },
    { target, component: 'mcp' },
  ]) {
    assert.equal(reloadEvidence([entry], [empty, { ...reload, input }, listed]).reloaded, false)
  }
  const retry = reloadEvidence([entry], [empty, reload, listed, badCall, receipt])
  assert.equal(retry.received, true)
  assert.equal(retry.attempts, 2)
  assert.equal(reloadEvidence([entry], [listed, receipt]).path, 'automatic')
  assert.equal(reloadEvidence([entry], [entry, ...review]).path, 'reopened')
  assert.equal(reloadEvidence([], review).path, 'not opened')
  assert.equal(
    reloadEvidence(
      [entry],
      [{ ...empty, result: 'target_invalid: workspace unknown' }, reload, listed, receipt],
    ).path,
    'unverified',
  )
  assert.equal(
    reloadEvidence([entry], [empty, { ...reload, result: 'timeout' }, listed, receipt]).path,
    'unverified',
  )
  assert.equal(
    reloadEvidence(
      [entry],
      [empty, reload, listed, { ...receipt, input: { ...receipt.input, target: 'node:bench' } }],
    ).received,
    false,
  )
})
