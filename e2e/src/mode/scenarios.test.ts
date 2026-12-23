import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { homeOf } from '../harness/profile.ts'

import { CONTEXT, NODES, ROOT_A } from './config.ts'
import { s2DefaultTarget } from './scenarios/s2-default-target.ts'
import { s7ShellJob } from './scenarios/s7-shell-job.ts'
import { s13Delegation } from './scenarios/s13-delegation.ts'

import type { ToolRow } from '../harness/events.ts'

import type { ScenarioInput } from './scenario.ts'

test.after(() => fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true }))

const NODE_A = `node:${NODES.a.alias}`
const NODE_B = `node:${NODES.b.alias}`
const CLUSTERS = '\u754ce\u0301\u{1f469}\u200d\u{1f4bb}'

function inputOf(rows: readonly ToolRow[], logDir: string): ScenarioInput {
  return {
    events: [],
    rows,
    during: undefined,
    traceDir: logDir,
    logDir,
    scenarioFile: '',
    text: '',
  }
}

function s2Rows(absoluteResult: string): ToolRow[] {
  const row = (tool: string, result: string): ToolRow => ({
    callId: tool,
    tool,
    input: {},
    status: 'completed',
    result,
  })
  return [
    row('ws_open', `node=${NODES.a.alias} workspace=root`),
    row('get_default_target', 'default target not set'),
    row('set_default_target', 'default target: ws:root'),
    row('get_default_target', 'default target: ws:root'),
    row('read', 'hello from node a'),
    {
      ...row('shell', `[exit 0]\n${ROOT_A}\nhello from node a`),
      input: { command: 'pwd; cat hello.txt' },
    },
    row('set_default_target', `default target: ${NODE_A}`),
    row('get_default_target', `default target: ${NODE_A}`),
    row('read', 'path_invalid: not_absolute'),
    row('shell', absoluteResult),
    row('get_default_target', `default target: ${NODE_A}`),
    row('set_default_target', `default target: ${NODE_B}`),
    row('get_default_target', `default target: ${NODE_B}`),
    { ...row('shell', `[exit 0]\n${homeOf(NODES.b)}`), input: { command: 'pwd' } },
    row('set_default_target', 'default target cleared'),
    row('get_default_target', 'default target not set'),
    row('read', 'hello from node a'),
    row('read', 'target_invalid target_missing'),
  ]
}

void test('s2 rejects an explicit node B read served by node A on the shared filesystem', async () => {
  const passing = await s2DefaultTarget.check(
    inputOf(s2Rows(`[exit 0]\n${homeOf(NODES.b)}\nhello from node b`), ''),
  )
  assert.deepEqual(
    passing.filter(([ok]) => !ok).map(([, detail]) => detail),
    [],
  )

  const misrouted = await s2DefaultTarget.check(
    inputOf(s2Rows(`[exit 0]\n${homeOf(NODES.a)}\nhello from node b`), ''),
  )
  assert.equal(
    misrouted.some(([ok, detail]) => !ok && detail.includes('explicit node B read')),
    true,
  )

  const bTextFromSharedFs = await s2DefaultTarget.check(inputOf(s2Rows('1:hello from node b'), ''))
  assert.equal(
    bTextFromSharedFs.some(([ok, detail]) => !ok && detail.includes('explicit node B read')),
    true,
  )
})

const JOB_RESULT_PATH = 'a'.repeat(32)
const SPILL_RESULT_PATH = 'b'.repeat(32)

function s7Rows(setResult: string, getResult: string): ToolRow[] {
  const nextSelector = JSON.stringify(['folded:4-5'])
  const body = `| Target | Job | Status |\n| --- | --- | --- |\n| ${NODE_A} | job-1 | running |\nbg demo ${NODE_A}`
  const next = `job_ls { targets: ${JSON.stringify([NODE_A])}, selector: ${nextSelector} }`
  const mergedNext = `job_ls { targets: ${JSON.stringify([NODE_A, NODE_B])}, selector: ${nextSelector} }`
  const folded = `\u21b3${CLUSTERS.repeat(80)}\n\u21b3${CLUSTERS.repeat(6)}`
  const row = (
    tool: string,
    result: string,
    input: Record<string, unknown>,
    callId = tool,
  ): ToolRow => ({ callId, tool, input, status: 'completed', result })
  return [
    row('set_default_target', `default target: ${NODE_A}`, { target: NODE_A }),
    row('shell', '[exit 0]\nfg-ok', {}),
    row(
      'shell',
      `started job-1 (bash)\nread with read { target: "result", path: "${JOB_RESULT_PATH}", selector: ["-200"] }`,
      {},
    ),
    row('read', 'bg-1\nbg-2', {
      target: 'result',
      path: JOB_RESULT_PATH,
      selector: ['-200'],
    }),
    row('job_ls', `${body}\nnext: ${next}`, {}),
    row('job_ls', `${body}\nnext: ${mergedNext}`, {}),
    row('job_ls', folded, {}),
    row('job_ls', folded, {}),
    row('job_kill', 'cancellation requested for job-1', {}),
    row('job_ls', `| ${NODE_A} | job-1 | killed |`, {}),
    row('shell', '[exit 17]', {}, 'spill-call'),
    row('set_default_target', setResult, { target: NODE_B }),
    row('get_default_target', getResult, {}),
    row('read', 'row-0001-abcdefghij', {
      target: 'result',
      path: SPILL_RESULT_PATH,
      selector: ['1-2'],
    }),
    row('read', 'row-3200-abcdefghij', {
      target: 'result',
      path: SPILL_RESULT_PATH,
      selector: ['-2'],
    }),
  ]
}

void test('s7 rejects a no-op default switch before the continuation reads', async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-mode-s7-'))
  const spillCount = path.join(ROOT_A, 'spill-count')
  try {
    fs.mkdirSync(path.dirname(spillCount), { recursive: true })
    fs.writeFileSync(spillCount, 'run\n')
    fs.writeFileSync(
      path.join(logDir, 's7-shell-job-requests.ndjson'),
      `${JSON.stringify({ kind: 'request', delegated: false, index: 0 })}\n`,
    )
    fs.writeFileSync(
      path.join(logDir, 's7-shell-job-request-0.json'),
      JSON.stringify({
        messages: [
          {
            role: 'tool',
            tool_call_id: 'spill-call',
            content: `read with read { target: "result", path: "${SPILL_RESULT_PATH}", selector: ["-200"] }`,
          },
        ],
      }),
    )
    const passing = await s7ShellJob.check(
      inputOf(s7Rows(`default target: ${NODE_B}`, `default target: ${NODE_B}`), logDir),
    )
    assert.deepEqual(
      passing.filter(([ok]) => !ok).map(([, detail]) => detail),
      [],
    )
    const noop = await s7ShellJob.check(
      inputOf(s7Rows(`default target: ${NODE_A}`, `default target: ${NODE_A}`), logDir),
    )
    const failed = noop.filter(([ok]) => !ok).map(([, detail]) => detail)
    assert.equal(failed.length, 2)
    assert.equal(
      failed.every((detail) => detail.includes('default switch')),
      true,
    )
  } finally {
    fs.rmSync(spillCount, { force: true })
    fs.rmSync(logDir, { recursive: true, force: true })
  }
})

void test('s7 rejects continuation reads that confuse a node target or job id with the result path', async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-mode-s7-confused-'))
  const spillCount = path.join(ROOT_A, 'spill-count')
  try {
    fs.mkdirSync(path.dirname(spillCount), { recursive: true })
    fs.writeFileSync(spillCount, 'run\n')
    fs.writeFileSync(
      path.join(logDir, 's7-shell-job-requests.ndjson'),
      `${JSON.stringify({ kind: 'request', delegated: false, index: 0 })}\n`,
    )
    fs.writeFileSync(
      path.join(logDir, 's7-shell-job-request-0.json'),
      JSON.stringify({
        messages: [
          {
            role: 'tool',
            tool_call_id: 'spill-call',
            content: `read with read { target: "result", path: "${SPILL_RESULT_PATH}", selector: ["-200"] }`,
          },
        ],
      }),
    )
    const results = await Promise.all(
      [
        { target: NODE_A, path: SPILL_RESULT_PATH, selector: ['1-2'] },
        { target: 'result', path: 'job-1', selector: ['1-2'] },
      ].map(async (badInput) => {
        const rows = s7Rows(`default target: ${NODE_B}`, `default target: ${NODE_B}`)
        const firstPage = rows[13]
        assert.ok(firstPage)
        rows[13] = { ...firstPage, input: badInput }
        return await s7ShellJob.check(inputOf(rows, logDir))
      }),
    )
    for (const checks of results) {
      const failed = checks.filter(([ok]) => !ok).map(([, detail]) => detail)
      assert.ok(
        failed.some((detail) => detail.includes('target result and the hinted path')),
        `expected result path confusion failure, got ${JSON.stringify(failed)}`,
      )
    }
  } finally {
    fs.rmSync(spillCount, { force: true })
    fs.rmSync(logDir, { recursive: true, force: true })
  }
})

void test('s13 rejects conflicting duplicate child receipts instead of keeping the last one', () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-mode-s13-'))
  try {
    fs.writeFileSync(
      path.join(logDir, 's13-delegation-requests.ndjson'),
      `${JSON.stringify({ kind: 'request', delegated: true, index: 0 })}\n`,
    )
    const call = {
      id: 'read-node',
      type: 'function',
      function: {
        name: 'read',
        arguments: JSON.stringify({ target: NODE_A, path: path.join(ROOT_A, 'hello.txt') }),
      },
    }
    const result = (content: string) => ({
      role: 'tool',
      tool_call_id: 'read-node',
      content,
    })
    const writeRequest = (toolCalls: unknown[], toolResults: unknown[]) => {
      fs.writeFileSync(
        path.join(logDir, 's13-delegation-request-0.json'),
        JSON.stringify({
          messages: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: null, tool_calls: toolCalls },
            ...toolResults,
          ],
        }),
      )
    }

    writeRequest([call], [result('hello from node a'), result('target_denied')])
    assert.throws(() => s13Delegation.check(inputOf([], logDir)), /duplicate result/u)

    writeRequest(
      [call, { ...call, function: { ...call.function, name: 'write' } }],
      [result('hello from node a')],
    )
    assert.throws(() => s13Delegation.check(inputOf([], logDir)), /duplicate tool call id/u)
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true })
  }
})
