import assert from 'node:assert/strict'
import test from 'node:test'

import { terminalFinal, toolOutcomes } from '../harness/events.ts'

import {
  FULL_EXPECTED_FINAL,
  FULL_MCP_RESOURCE,
  FULL_NODE,
  FULL_WORKSPACE,
  fullChecks,
  toolOutcomeStats,
} from './checks.ts'

import type { DshEvent } from '../harness/events.ts'
import type { Check } from '../mode/scenario.ts'

const ROOT = '/tmp/full-e2e/node/root'
const OPTIONS = { node: FULL_NODE, workspace: FULL_WORKSPACE, root: ROOT } as const
const RESULT_PATH = '0123456789abcdef0123456789abcdef'

interface Exchange {
  tool: string
  input: Record<string, unknown>
  status: 'completed' | 'error' | 'missing'
  result: string
  callId?: string
  resultCallId?: string
}

const isResultRead = (exchange: Exchange) =>
  exchange.tool === 'read' && exchange.input.target === 'result'

interface EventOptions {
  readonly final?: boolean
  readonly finalText?: string
  readonly text?: string
}

function seqTail(): string {
  return Array.from({ length: 20 }, (_, index) => {
    const line = 4981 + index
    return `${line}:${line}`
  }).join('\n')
}

function eventsOf(exchanges: readonly Exchange[], options: EventOptions = {}): DshEvent[] {
  const events: DshEvent[] = []
  let nextId = 0
  for (const exchange of exchanges) {
    const callId = exchange.callId ?? `call-${++nextId}`
    events.push({ type: 'tool_call', callId, tool: exchange.tool, input: exchange.input })
    if (exchange.status !== 'missing') {
      events.push({
        type: 'tool_result',
        callId: exchange.resultCallId ?? callId,
        status: exchange.status,
        result: exchange.result,
      })
    }
  }
  const finalText = options.finalText ?? FULL_EXPECTED_FINAL
  events.push({ type: 'text', text: options.text ?? finalText })
  if (options.final !== false) events.push({ type: 'final', text: finalText, reason: null })
  return events
}

function successfulExchanges(): Exchange[] {
  const completed = (tool: string, input: Record<string, unknown>, result: string): Exchange => ({
    tool,
    input,
    status: 'completed',
    result,
  })
  return [
    completed(
      'node_ls',
      {},
      `1:| Target | Node | Status | Machine |\n2:| --- | --- | --- | --- |\n3:| node:${FULL_NODE} | ${FULL_NODE} | online | e2e-lab |`,
    ),
    completed(
      'ws_open',
      { target: `node:${FULL_NODE}`, path: ROOT, name: FULL_WORKSPACE },
      `target=ws:${FULL_WORKSPACE} node=${FULL_NODE} workspace=${FULL_WORKSPACE} path=${ROOT} (running) lifecycle=open holders=1 mcp [full]`,
    ),
    completed(
      'set_default_target',
      { target: `ws:${FULL_WORKSPACE}` },
      `default target: ws:${FULL_WORKSPACE}`,
    ),
    completed('read', { path: 'notes.txt' }, '1:hello from the full e2e node'),
    completed('write', { path: 'cycle.txt', content: 'alpha\n' }, 'wrote cycle.txt'),
    completed(
      'edit',
      { path: 'cycle.txt', old_string: 'alpha', new_string: 'beta' },
      'edited cycle.txt (1 replacements)',
    ),
    completed('read', { path: 'cycle.txt' }, '1:beta'),
    completed(
      'glob',
      { path: '.', pattern: '*.txt' },
      '1:| Path | Kind |\n2:| --- | --- |\n3:| beta.txt | file |\n4:| cycle.txt | file |\n5:| notes.txt | file |',
    ),
    completed(
      'grep',
      { path: '.', pattern: 'beta' },
      '1:    beta.txt:1: beta line\n2:    cycle.txt:1: beta',
    ),
    completed(
      'shell',
      { workdir: '.', command: 'printf "fg-ok\\n"', shell: 'bash', timeout_ms: 30000 },
      '[exit 0]\nfg-ok',
    ),
    completed(
      'shell',
      { workdir: '.', command: 'seq 1 5000', run_in_background: true, timeout_ms: 30000 },
      `started 7-abc (bash)\nread with read { target: "result", path: "${RESULT_PATH}", selector: ["-200"] }`,
    ),
    completed('read', { target: 'result', path: RESULT_PATH, selector: ['-20'] }, seqTail()),
    completed(
      'job_ls',
      {},
      `1:| Target | Job | Status | Shell | Command | Description | Detail | Bytes | Lines | Exit |\n2:| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n3:| node:${FULL_NODE} | 7-abc | completed | bash | seq 1 5000 |  |  | 22900 | 5000 | 0 |`,
    ),
    completed('job_kill', { id: '7-abc' }, '7-abc had already finished; nothing was signalled'),
    completed(
      'write',
      { target: 'global', path: 'AGENTS.md', content: '# Agents\nbe careful\n' },
      'wrote AGENTS.md (22 B)',
    ),
    completed('read', { target: 'global', path: 'AGENTS.md' }, '1:# Agents\n2:be careful'),
    completed(
      'mcp_ls',
      { target: `ws:${FULL_WORKSPACE}`, server: 'full', selector: ['folded:1-34'] },
      '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| full | tool-01 | Synthetic tool 1 |\nnext: mcp_ls { target: "ws:proj", server: "full", selector: ["folded:35-36"] }',
    ),
    completed(
      'mcp_ls',
      { target: `ws:${FULL_WORKSPACE}`, server: 'full', selector: ['folded:35-36'] },
      '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| full | tool-34 | Synthetic tool 34 |',
    ),
    completed(
      'mcp_tool_describe',
      { server: 'full', tool: 'tool-34' },
      '1:## tool-34\n2:\n3:Synthetic tool 34\n4:\n5:```ts\n6:type Full_Tool34Args = Record<string, unknown>;\n7:```',
    ),
    completed(
      'mcp_res',
      { server: 'full', uri: FULL_MCP_RESOURCE, selector: ['301-301'] },
      '301:full memo 301',
    ),
  ]
}

function checkOutcomes(events: readonly DshEvent[], code = 0): Check[] {
  return fullChecks(code, events, OPTIONS)
}

function assertPasses(events: readonly DshEvent[]): void {
  for (const [ok, label] of checkOutcomes(events)) assert.equal(ok, true, label)
}

function failedLabels(events: readonly DshEvent[], code = 0): string[] {
  return checkOutcomes(events, code)
    .filter(([ok]) => !ok)
    .map(([, label]) => label)
}

function findExchange(
  exchanges: readonly Exchange[],
  predicate: (exchange: Exchange) => boolean,
): Exchange {
  const exchange = exchanges.find(predicate)
  if (exchange === undefined) throw new Error('fixture exchange not found')
  return exchange
}

function assertFails(
  exchanges: readonly Exchange[],
  fragment: string,
  options: EventOptions = {},
  code = 0,
): void {
  const labels = failedLabels(eventsOf(exchanges, options), code)
  assert.ok(
    labels.some((label) => label.includes(fragment)),
    `expected ${JSON.stringify(fragment)} among ${JSON.stringify(labels)}`,
  )
}

function mutate(
  predicate: (exchange: Exchange) => boolean,
  apply: (exchange: Exchange) => void,
): Exchange[] {
  const exchanges = successfulExchanges()
  apply(findExchange(exchanges, predicate))
  return exchanges
}

const isTool = (tool: string) => (exchange: Exchange) => exchange.tool === tool

void test('accepts a complete run and reports zero failures', () => {
  const events = eventsOf(successfulExchanges())
  assertPasses(events)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 0)
  assert.equal(stats.recovered, 0)
  assert.equal(stats.pending.length, 0)
  assert.equal(terminalFinal(events)?.text, FULL_EXPECTED_FINAL)
})

void test('accepts a run whose final text has surrounding whitespace', () => {
  assertPasses(eventsOf(successfulExchanges(), { finalText: ' \nALL-COMPLETE\n\t' }))
})

void test('accepts omitted workspace workdir and search paths as the root defaults', () => {
  const exchanges = successfulExchanges()
  const foreground = findExchange(
    exchanges,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background !== true,
  )
  delete foreground.input.workdir
  const background = findExchange(
    exchanges,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background === true,
  )
  delete background.input.workdir
  findExchange(exchanges, isTool('glob')).input = { pattern: '*.txt' }
  findExchange(exchanges, isTool('grep')).input = { pattern: 'beta' }
  assertPasses(eventsOf(exchanges))
})

void test('accepts a cancellation receipt for a running job and rejects a completed job claiming cancellation', () => {
  const running = successfulExchanges()
  const list = findExchange(running, isTool('job_ls'))
  list.result = list.result
    .replace('| completed |', '| running |')
    .replace('| 5000 | 0 |', '| 5000 |  |')
  findExchange(running, isTool('job_kill')).result = 'cancellation requested for 7-abc'
  assertPasses(eventsOf(running))

  const lying = successfulExchanges()
  findExchange(lying, isTool('job_kill')).result = 'cancellation requested for 7-abc'
  assertFails(lying, 'job_kill did not use')
})

void test('allows a first missing-workdir failure followed by the corrected call and counts one recovery', () => {
  const exchanges = successfulExchanges()
  const foreground = exchanges.findIndex((exchange) => exchange.tool === 'shell')
  assert.ok(foreground >= 0)
  exchanges.splice(foreground, 0, {
    tool: 'shell',
    input: { command: 'printf "fg-ok\\n"', timeout_ms: 30000 },
    status: 'error',
    result: 'workdir is required',
  })
  const events = eventsOf(exchanges)
  assertPasses(events)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 1)
  assert.equal(stats.unrecovered.length, 0)
})

void test('does not recover an unrelated failed shell command through the required foreground call', () => {
  const exchanges = successfulExchanges()
  const foreground = exchanges.findIndex((exchange) => exchange.tool === 'shell')
  assert.ok(foreground >= 0)
  exchanges.splice(foreground, 0, {
    tool: 'shell',
    input: { workdir: '/nonexistent', command: 'pwd', timeout_ms: 30000 },
    status: 'error',
    result: 'path_invalid: workdir does not exist',
  })
  const events = eventsOf(exchanges)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 0)
  assert.equal(stats.unrecovered.length, 1)
  assertFails(exchanges, 'unrecovered')
})

void test('requires the same file or search pattern to recover a failure', () => {
  for (const [tool, attempted, unrelated] of [
    ['delete', { path: './missing.txt' }, { path: 'alpha.txt' }],
    ['grep', { path: '.', pattern: 'missing' }, { path: '.', pattern: 'beta' }],
    ['glob', { path: '.', pattern: '*.md' }, { path: '.', pattern: '*.txt' }],
  ] as const) {
    const calls = successfulExchanges()
    calls.push(
      { tool, input: attempted, status: 'error', result: 'upstream_error: unavailable' },
      {
        tool,
        input: unrelated,
        status: 'completed',
        result: tool === 'delete' ? 'deleted 1 entries under alpha.txt' : '1:beta.txt',
      },
    )
    assertFails(calls, 'unrecovered')
    const retried = tool === 'delete' ? { path: 'missing.txt' } : attempted
    calls.push({
      tool,
      input: retried,
      status: 'completed',
      result: tool === 'delete' ? 'deleted 1 entries under missing.txt' : 'no matches',
    })
    assert.equal(toolOutcomeStats(eventsOf(calls), OPTIONS).recovered, 1)
  }
})

void test('counts nonzero foreground exits as failures even after the checklist', () => {
  const exchanges = successfulExchanges()
  exchanges.push({
    tool: 'shell',
    input: { workdir: '.', command: 'true', timeout_ms: 30000 },
    status: 'completed',
    result: '[exit 7]\n',
  })
  const events = eventsOf(exchanges)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 0)
  assert.equal(stats.unrecovered.length, 1)
  assertFails(exchanges, 'unrecovered')
})

void test('keeps the ordered job prefix when the kill result is missing', () => {
  const exchanges = mutate(isTool('job_kill'), (exchange) => {
    exchange.status = 'missing'
  })
  const labels = failedLabels(eventsOf(exchanges))
  assert.ok(labels.some((label) => label.includes('paired result')))
  assert.ok(labels.some((label) => label.includes('job_kill did not use')))
  assert.ok(!labels.some((label) => label.includes('result read did not')))
  assert.ok(!labels.some((label) => label.includes('job_ls did not show')))
})

void test('uses the same full options for statistics and check recovery', () => {
  const exchanges = successfulExchanges()
  const notesIndex = exchanges.findIndex(
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'notes.txt',
  )
  assert.ok(notesIndex >= 0)
  exchanges.splice(notesIndex, 0, {
    tool: 'read',
    input: { path: `${ROOT}/notes.txt` },
    status: 'completed',
    result:
      'path_invalid: path must be relative when a workspace is set ({"reason":"absolute_in_workspace"})',
  })
  const events = eventsOf(exchanges)
  assertPasses(events)
  const stats = toolOutcomeStats(events, { ...OPTIONS, mcpServer: 'full' })
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 1)
  assert.equal(stats.unrecovered.length, 0)
})

void test('fails a trailing unrecovered failure even when every required step succeeded', () => {
  const exchanges = successfulExchanges()
  exchanges.push({
    tool: 'read',
    input: { path: 'missing.txt' },
    status: 'error',
    result: 'path_invalid',
  })
  const events = eventsOf(exchanges)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 0)
  assert.equal(stats.unrecovered.length, 1)
  assertFails(exchanges, 'unrecovered')
})

void test('does not recover a failed read through an unrelated later success', () => {
  const exchanges = successfulExchanges()
  const globalRead = exchanges.findIndex(
    (exchange) => exchange.tool === 'read' && exchange.input.target === 'global',
  )
  assert.ok(globalRead >= 0)
  exchanges.splice(globalRead, 0, {
    tool: 'read',
    input: { path: 'missing.txt' },
    status: 'completed',
    result: 'path_invalid: cannot resolve missing.txt ({"reason":"not_found"})',
  })
  const events = eventsOf(exchanges)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.equal(stats.failed, 1)
  assert.equal(stats.recovered, 0)
  assert.equal(stats.unrecovered.length, 1)
  assertFails(exchanges, 'unrecovered')
})

void test('classifies completed-status coded failures as failures and rejects a direct beta write replacing the edit', () => {
  const exchanges = successfulExchanges()
  const editIndex = exchanges.findIndex((exchange) => exchange.tool === 'edit')
  findExchange(exchanges, isTool('edit')).result =
    'edit_no_match: old_string was not found ({"reason":"no_match"})'
  exchanges.splice(editIndex + 1, 0, {
    tool: 'write',
    input: { path: 'cycle.txt', content: 'beta\n' },
    status: 'completed',
    result: 'wrote cycle.txt',
  })
  const events = eventsOf(exchanges)
  const stats = toolOutcomeStats(events, OPTIONS)
  assert.ok(stats.failed >= 1)
  assertFails(exchanges, 'edited from alpha to beta')

  const wrongNotes = mutate(
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'notes.txt',
    (exchange) => {
      exchange.result =
        'target_invalid: pass target or set a default target ({"reason":"target_missing"})'
    },
  )
  assertFails(wrongNotes, 'notes.txt')
})

void test('replays intervening cycle.txt mutations instead of applying the edit to a stale write', () => {
  const exchanges = successfulExchanges()
  const editIndex = exchanges.findIndex((exchange) => exchange.tool === 'edit')
  exchanges.splice(editIndex, 0, {
    tool: 'write',
    input: { path: 'cycle.txt', content: 'alpha-x\n' },
    status: 'completed',
    result: 'wrote cycle.txt',
  })
  const movedEdit = exchanges.findIndex((exchange) => exchange.tool === 'edit')
  exchanges.splice(movedEdit + 1, 0, {
    tool: 'write',
    input: { path: 'cycle.txt', content: 'beta\n' },
    status: 'completed',
    result: 'wrote cycle.txt',
  })
  assertFails(exchanges, 'edited from alpha to beta')
})

void test('a node overwrite invalidates the workspace cycle for the same file only', () => {
  const intervening = (file: string) => {
    const calls = successfulExchanges()
    const edit = calls.findIndex((call) => call.tool === 'edit')
    for (const [index, content] of [
      [edit, 'alpha-x\n'],
      [edit + 2, 'beta\n'],
    ] as const) {
      calls.splice(index, 0, {
        tool: 'write',
        input: { target: `node:${FULL_NODE}`, path: `${ROOT}/${file}`, content },
        status: 'completed',
        result: `wrote ${ROOT}/${file}`,
      })
    }
    return calls
  }
  for (const relative of ['cycle.txt', './cycle.txt', './/.//cycle.txt']) {
    assertFails(intervening(relative), 'edited from alpha to beta')
  }
  assertPasses(eventsOf(intervening('elsewhere/cycle.txt')))
})

void test('invalidates the cycle write on delete and replacement', () => {
  const exchanges = successfulExchanges()
  const editIndex = exchanges.findIndex((exchange) => exchange.tool === 'edit')
  exchanges.splice(
    editIndex,
    0,
    {
      tool: 'delete',
      input: { path: 'cycle.txt' },
      status: 'completed',
      result: 'deleted 1 entries under cycle.txt',
    },
    {
      tool: 'write',
      input: { path: 'cycle.txt', content: 'gamma\n' },
      status: 'completed',
      result: 'wrote cycle.txt',
    },
  )
  findExchange(exchanges, isTool('edit')).input = {
    path: 'cycle.txt',
    old_string: 'gamma',
    new_string: 'beta',
  }
  assertFails(exchanges, 'was not written as alpha')
  assertFails(exchanges, 'edited from alpha to beta')
})

void test('pairs calls and results by callId, including out-of-order results and duplicates', () => {
  const rows = toolOutcomes([
    { type: 'tool_call', callId: 'a', tool: 'read', input: { path: 'a' } },
    { type: 'tool_call', callId: 'b', tool: 'read', input: { path: 'b' } },
    { type: 'tool_result', callId: 'b', status: 'completed', result: 'b' },
    { type: 'tool_result', callId: 'a', status: 'error', result: 'a' },
  ])
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.callId, 'a')
  assert.equal(rows[0]?.status, 'error')
  assert.equal(rows[1]?.callId, 'b')
  assert.equal(rows[1]?.status, 'completed')

  const duplicate = toolOutcomes([
    { type: 'tool_call', callId: 'same', tool: 'read', input: {} },
    { type: 'tool_call', callId: 'same', tool: 'read', input: {} },
    { type: 'tool_result', callId: 'same', status: 'completed', result: 'ok' },
  ])
  assert.equal(duplicate.length, 2)
  assert.equal(duplicate[0]?.status, 'completed')
  assert.equal(duplicate[1]?.status, 'pending')

  const mismatched = eventsOf([
    {
      tool: 'node_ls',
      input: {},
      status: 'completed',
      result: '| Target | Node | Status | Machine |',
      callId: 'call-one',
      resultCallId: 'another-call',
    },
  ])
  assert.deepEqual(toolOutcomeStats(mismatched, OPTIONS).pending, ['call-one'])
})

void test('fails wrong result read path, target, or window and wrong job listing or kill', () => {
  assertFails(
    mutate(isResultRead, (exchange) => {
      exchange.input = { target: 'result', path: 'f'.repeat(32), selector: ['-20'] }
    }),
    'result read',
  )
  assertFails(
    mutate(isResultRead, (exchange) => {
      exchange.input = { target: 'ws:proj', path: RESULT_PATH, selector: ['-20'] }
    }),
    'result read',
  )
  assertFails(
    mutate(isResultRead, (exchange) => {
      exchange.input = { target: `node:${FULL_NODE}`, path: RESULT_PATH, selector: ['-20'] }
    }),
    'result read',
  )
  assertFails(
    mutate(isResultRead, (exchange) => {
      exchange.input = { target: 'result', path: '7-abc', selector: ['-20'] }
    }),
    'result read',
  )
  assertFails(
    mutate(isResultRead, (exchange) => {
      exchange.input = { target: 'result', path: RESULT_PATH, selector: ['-200'] }
    }),
    'result read',
  )
  assertFails(
    mutate(isTool('job_ls'), (exchange) => {
      exchange.result = exchange.result.replace(`node:${FULL_NODE}`, 'node:other')
    }),
    'job_ls did not show',
  )
  assertFails(
    mutate(isTool('job_kill'), (exchange) => {
      exchange.input = { id: '8-other' }
    }),
    'job_kill did not use',
  )
  const wrongStart = successfulExchanges()
  findExchange(
    wrongStart,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background === true,
  ).input = {
    workdir: '.',
    command: 'seq 1 5000',
    run_in_background: true,
    timeout_ms: 30000,
    target: `node:${FULL_NODE}`,
  }
  assertFails(wrongStart, 'background shell did not start')

  const jobIdHint = successfulExchanges()
  findExchange(
    jobIdHint,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background === true,
  ).result =
    'started 7-abc (bash)\nread with read { target: "result", path: "7-abc", selector: ["-200"] }'
  assertFails(jobIdHint, 'background shell did not start')
})

void test('joins matching folded job_ls continuation pages before validating the row', () => {
  const exchanges = successfulExchanges()
  const listIndex = exchanges.findIndex((exchange) => exchange.tool === 'job_ls')
  assert.ok(listIndex >= 0)
  const targets = [`node:${FULL_NODE}`]
  exchanges.splice(
    listIndex,
    1,
    {
      tool: 'job_ls',
      input: { targets, selector: ['folded:1-3'] },
      status: 'completed',
      result: `1:| Target | Job | Status | Shell | Command | Description | Detail | Bytes | Lines | Exit |\n2:| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n3:| node:${FULL_NODE} | 7-abc | completed | bash | seq 1 5000 | folded description \nnext: job_ls { targets: ["node:${FULL_NODE}"], selector: ["folded:4-5"] }`,
    },
    {
      tool: 'job_ls',
      input: { targets, selector: ['folded:4-5'] },
      status: 'completed',
      result: '↳continues across\n↳the next page |  | 22900 | 5000 | 0 |',
    },
  )
  assertPasses(eventsOf(exchanges))
})

void test('rejects failed background jobs even with the complete tail and rejects reversed job order', () => {
  const failed = successfulExchanges()
  const list = findExchange(failed, isTool('job_ls'))
  list.result = list.result
    .replace('| completed |', '| failed |')
    .replace('| 5000 | 0 |', '| 5000 | 7 |')
  assertFails(failed, 'job_ls did not show')

  const reversed = successfulExchanges()
  const killIndex = reversed.findIndex((exchange) => exchange.tool === 'job_kill')
  const [kill] = reversed.splice(killIndex, 1)
  const readIndex = reversed.findIndex((exchange) => isResultRead(exchange))
  reversed.splice(readIndex, 0, kill)
  assertFails(reversed, 'job_kill did not use')
})

void test('fails wrong files, wrong cycle edit, missing tail, and glob/grep beta.txt substitution', () => {
  const wrongNotes = mutate(
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'notes.txt',
    (exchange) => {
      exchange.input = { path: 'beta.txt' }
      exchange.result = '1:beta line'
    },
  )
  assertFails(wrongNotes, 'notes.txt')

  const wrongEdit = mutate(isTool('edit'), (exchange) => {
    exchange.input = { path: 'cycle.txt', old_string: 'alpha', new_string: 'gamma' }
  })
  assertFails(wrongEdit, 'edited from alpha to beta')
  assertFails(wrongEdit, 'read back as beta')

  const missingTail = mutate(isResultRead, (exchange) => {
    exchange.result = exchange.result.split('\n').slice(0, 19).join('\n')
  })
  assertFails(missingTail, '4981-5000')
  const wrongWindow = mutate(isResultRead, (exchange) => {
    exchange.result = Array.from({ length: 20 }, (_, index) => `${index + 1}:${index + 1}`).join(
      '\n',
    )
  })
  assertFails(wrongWindow, '4981-5000')

  const substituted = successfulExchanges()
  findExchange(substituted, isTool('glob')).result =
    '1:| Path | Kind |\n2:| --- | --- |\n3:| beta.txt | file |\n4:| notes.txt | file |'
  findExchange(substituted, isTool('grep')).result = '1:    beta.txt:1: beta line'
  assertFails(substituted, 'glob *.txt did not hit cycle.txt')
  assertFails(substituted, 'grep beta did not hit cycle.txt')
})

void test('fails a foreground shell exited nonzero or lacking fg-ok', () => {
  const nonzero = successfulExchanges()
  findExchange(
    nonzero,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background !== true,
  ).result = '[exit 1]\nfg-ok\n'
  assertFails(nonzero, 'foreground shell did not exit 0 with fg-ok')

  const quiet = successfulExchanges()
  findExchange(
    quiet,
    (exchange) => exchange.tool === 'shell' && exchange.input.run_in_background !== true,
  ).result = '[exit 0]\nsomething else\n'
  assertFails(quiet, 'foreground shell did not exit 0 with fg-ok')
})

void test('fails altered global read-back or another global path', () => {
  assertFails(
    mutate(
      (exchange) =>
        exchange.tool === 'read' &&
        exchange.input.target === 'global' &&
        exchange.input.path === 'AGENTS.md',
      (exchange) => {
        exchange.result = '1:# Agents\n2:changed'
      },
    ),
    'global AGENTS.md was not written and read back',
  )
  assertFails(
    mutate(
      (exchange) =>
        exchange.tool === 'read' &&
        exchange.input.target === 'global' &&
        exchange.input.path === 'AGENTS.md',
      (exchange) => {
        exchange.input = { target: 'global', path: 'OTHER.md' }
      },
    ),
    'global AGENTS.md was not written and read back',
  )
})

void test('accepts raw reads, CRLF-normalized bodies, raw search and job tables, and raw describe', () => {
  const exchanges = successfulExchanges()
  findExchange(
    exchanges,
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'notes.txt',
  ).input = { path: 'notes.txt', selector: ['raw'] }
  findExchange(
    exchanges,
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'notes.txt',
  ).result = 'hello from the full e2e node'
  const cycleRead = findExchange(
    exchanges,
    (exchange) => exchange.tool === 'read' && exchange.input.path === 'cycle.txt',
  )
  cycleRead.input = { path: 'cycle.txt', selector: ['raw'] }
  cycleRead.result = 'beta'
  const globalWrite = findExchange(
    exchanges,
    (exchange) => exchange.tool === 'write' && exchange.input.target === 'global',
  )
  globalWrite.input = { target: 'global', path: 'AGENTS.md', content: '# Agents\r\nbe careful\r\n' }
  const globalRead = findExchange(
    exchanges,
    (exchange) => exchange.tool === 'read' && exchange.input.target === 'global',
  )
  globalRead.input = { target: 'global', path: 'AGENTS.md', selector: ['raw'] }
  globalRead.result = '# Agents\nbe careful'
  const glob = findExchange(exchanges, isTool('glob'))
  glob.input = { path: '.', pattern: '*.txt', selector: ['raw'] }
  glob.result = '| Path | Kind |\n| --- | --- |\n| beta.txt | file |\n| cycle.txt | file |'
  const grep = findExchange(exchanges, isTool('grep'))
  grep.input = { path: '.', pattern: 'beta', selector: ['raw'] }
  grep.result = '    beta.txt:1: beta line\n    cycle.txt:1: beta'
  const list = findExchange(exchanges, isTool('job_ls'))
  list.input = { selector: ['raw'] }
  list.result = `| Target | Job | Status | Shell | Command | Description | Detail | Bytes | Lines | Exit |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| node:${FULL_NODE} | 7-abc | completed | bash | seq 1 5000 |  |  | 22900 | 5000 | 0 |`
  const describe = findExchange(exchanges, isTool('mcp_tool_describe'))
  describe.input = { server: 'full', tool: 'tool-34', selector: ['raw'] }
  describe.result =
    '## tool-34\n\nSynthetic tool 34\n\n```ts\ntype Full_Tool34Args = Record<string, unknown>;\n```'
  assertPasses(eventsOf(exchanges))
})

void test('fails wrong MCP continuation, description, or resource line', () => {
  assertFails(
    mutate(
      (exchange) =>
        exchange.tool === 'mcp_ls' &&
        Array.isArray(exchange.input.selector) &&
        exchange.input.selector[0] === 'folded:35-36',
      (exchange) => {
        exchange.input = { target: 'ws:proj', server: 'full', selector: ['folded:1-34'] }
      },
    ),
    'second mcp_ls did not copy',
  )
  assertFails(
    mutate(
      (exchange) =>
        exchange.tool === 'mcp_ls' &&
        Array.isArray(exchange.input.selector) &&
        exchange.input.selector[0] === 'folded:35-36',
      (exchange) => {
        exchange.input = {
          target: `node:${FULL_NODE}`,
          server: 'full',
          selector: ['folded:35-36'],
        }
      },
    ),
    'second mcp_ls did not copy',
  )
  assertFails(
    mutate(isTool('mcp_tool_describe'), (exchange) => {
      exchange.input = { server: 'full', tool: 'tool-33' }
    }),
    'mcp_tool_describe did not describe tool-34',
  )
  assertFails(
    mutate(isTool('mcp_res'), (exchange) => {
      exchange.result = '300:full memo 300'
    }),
    'mcp_res did not return line 301',
  )
})

void test('fails an appended final summary, missing terminal final, or nonzero dsh exit', () => {
  assertFails(successfulExchanges(), 'final answer is exactly ALL-COMPLETE', {
    finalText: 'All seven steps succeeded:\n1. done\nALL-COMPLETE',
  })
  assertFails(successfulExchanges(), 'terminal final event is present', {
    final: false,
    text: 'ALL-COMPLETE',
    finalText: 'ALL-COMPLETE',
  })
  assertFails(successfulExchanges(), 'dsh exited 1', {}, 1)
})
