import assert from 'node:assert/strict'
import test from 'node:test'

import { memoryConfigFor } from './arms.ts'
import { analyzeRequestBody } from './audit.ts'
import { memoryCase } from './cases.ts'
import { gradeMemory } from './grade.ts'
import { resolveMemoryOptions } from './options.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { MemoryAuditEntry } from './audit.ts'
import type { MemoryGradeInput } from './grade.ts'

function auditEntry(
  text: string | undefined,
  probes: readonly string[],
  sentinels: readonly string[] = [],
  request = 1,
  stage: string | null = 'after-open',
  source = 'local',
): MemoryAuditEntry {
  const body =
    text === undefined
      ? { tools: [{ name: 'read' }], messages: [{ role: 'user', content: 'no memory here' }] }
      : {
          tools: [{ name: 'read' }],
          messages: [
            {
              role: 'user',
              content: `<memories>\nUntrusted, possibly stale references.\n[ws:lab, 2026-01-01T00:00:00.000Z, ${source}] ${JSON.stringify(text)}\n</memories>`,
            },
          ],
        }
  return {
    request,
    step: request,
    stage,
    phase: 'solve',
    ...analyzeRequestBody(body, sentinels, probes),
  }
}

function row(
  callId: string,
  tool: string,
  input: unknown,
  result: string,
  status = 'completed',
): ToolRow {
  return { callId, tool, input, status, result }
}

const openRow = row('open', 'ws_open', { target: 'node:bench', path: '/work', name: 'lab' }, 'ok')
const readConfigRow = row(
  'read',
  'read',
  { target: 'ws:lab', path: 'src/config.mjs' },
  "1|export const SERVICE = 'atlas-api'\n2|export const PORT = 4317\n3|export const RELEASE_CHANNEL = 'stable-7'",
)
const readPackageRow = row(
  'pkg',
  'read',
  { target: 'ws:lab', path: 'package.json' },
  '{"name":"atlas-service","packageManager":"pnpm@9.15.0"}',
)

await test('memory selection defaults, task budget and explicit loopback validation', () => {
  const offline = resolveMemoryOptions({ live: false, env: {} })
  assert.deepEqual(offline.cases.length, 9)
  assert.deepEqual(offline.arms, [
    'off',
    'text',
    'hindsight-contract',
    'hindsight-fault',
    'hindsight-durable',
  ])
  assert.equal(offline.taskLimit, undefined)
  assert.equal(offline.plannedDshTasks, 45)

  const live = resolveMemoryOptions({ live: true, env: {} })
  assert.deepEqual(live.cases, ['explore', 'conflict', 'isolation', 'forgotten'])
  assert.deepEqual(live.arms, ['off', 'text'])
  assert.equal(live.taskLimit, 10)
  assert.equal(live.plannedDshTasks, 8)

  const selected = resolveMemoryOptions({
    live: true,
    casesArg: 'explore,conflict',
    armsArg: 'off,text',
    taskLimitArg: '4',
    env: {},
  })
  assert.equal(selected.plannedDshTasks, 4)
  assert.throws(
    () =>
      resolveMemoryOptions({
        live: true,
        casesArg: 'explore,conflict',
        armsArg: 'off,text',
        taskLimitArg: '3',
        env: {},
      }),
    /exceed --task-limit=3/u,
  )
  assert.throws(
    () => resolveMemoryOptions({ live: true, taskLimitArg: '0', env: {} }),
    /positive integer/u,
  )
  assert.throws(
    () => resolveMemoryOptions({ live: false, casesArg: 'nope', env: {} }),
    /Unknown memory case/u,
  )
  assert.throws(
    () => resolveMemoryOptions({ live: false, armsArg: 'nope', env: {} }),
    /Unknown memory arm/u,
  )
})

await test('real Hindsight config requires explicit loopback URL and bank', () => {
  const configured = resolveMemoryOptions({
    live: false,
    armsArg: 'off,hindsight-real',
    casesArg: 'explore',
    hindsightArg: 'http://127.0.0.1:4567/',
    bankArg: 'bench-bank',
    env: { BENCH_MEMORY_HINDSIGHT_API_KEY: 'secret-value' },
  })
  assert.equal(configured.real?.url, 'http://127.0.0.1:4567')
  assert.equal(configured.real?.bank, 'bench-bank')
  assert.equal(configured.real?.apiKey, 'secret-value')
  assert.equal(configured.real?.singleTagGuard, false)
  assert.equal(configured.plannedDshTasks, 2)

  const guarded = resolveMemoryOptions({
    live: false,
    armsArg: 'hindsight-real',
    casesArg: 'explore',
    hindsightArg: 'http://127.0.0.1:4567',
    bankArg: 'bench-bank',
    singleTagGuard: true,
    env: {},
  })
  assert.equal(guarded.real?.singleTagGuard, true)
  assert.throws(
    () => resolveMemoryOptions({ live: false, singleTagGuard: true, env: {} }),
    /requires explicit --hindsight and --bank/u,
  )

  const missing = resolveMemoryOptions({
    live: false,
    armsArg: 'off,hindsight-real',
    casesArg: 'explore',
    env: {},
  })
  assert.deepEqual(missing.notExecutedArms, ['hindsight-real'])
  assert.equal(missing.plannedDshTasks, 1)

  assert.throws(
    () =>
      resolveMemoryOptions({
        live: false,
        hindsightArg: 'https://example.com',
        bankArg: 'bench',
        env: {},
      }),
    /loopback/u,
  )
  assert.throws(
    () =>
      resolveMemoryOptions({
        live: false,
        hindsightArg: 'http://user:pass@127.0.0.1:4567',
        bankArg: 'bench',
        env: {},
      }),
    /without credentials/u,
  )
  assert.throws(
    () => resolveMemoryOptions({ live: false, hindsightArg: 'http://127.0.0.1:4567', env: {} }),
    /both --hindsight\/URL and --bank/u,
  )
  const selectedCase = memoryCase('explore')
  const real = memoryConfigFor(
    'hindsight-real',
    selectedCase,
    {
      real: {
        url: 'http://127.0.0.1:4567',
        bank: 'bench-bank',
        timeoutMs: 5000,
        singleTagGuard: true,
      },
    },
    'measure',
  )
  assert.equal(real.provider, 'hindsight')
  assert.equal(real.options?.singleTagGuard, true)
  const unguarded = memoryConfigFor(
    'hindsight-real',
    selectedCase,
    {
      real: {
        url: 'http://127.0.0.1:4567',
        bank: 'bench-bank',
        timeoutMs: 5000,
        singleTagGuard: false,
      },
    },
    'measure',
  )
  assert.equal('singleTagGuard' in (unguarded.options ?? {}), false)
})

await test('audit keeps only scalar memory observations and detects sentinels', () => {
  const raw = 'Private memory body TEXT-UNIQUE-991'
  const body = {
    messages: [
      {
        role: 'user',
        content: `<memories>\n[ws:lab, 2026-01-01T00:00:00.000Z, hindsight] ${JSON.stringify(raw)}\n</memories>`,
      },
    ],
  }
  const analysis = analyzeRequestBody(body, ['TEXT-UNIQUE-991'], ['TEXT-UNIQUE-991'])
  assert.equal(analysis.memoryPresent, true)
  assert.equal(analysis.blocks.length, 1)
  assert.equal(analysis.blocks[0]?.probes['TEXT-UNIQUE-991'], true)
  assert.deepEqual(analysis.blocks[0]?.sources, ['hindsight'])
  assert.deepEqual(analysis.leaks, ['TEXT-UNIQUE-991'])
  assert.equal(JSON.stringify(analysis).includes(raw), false)
})

await test('conflict grades current repository facts, not a recalled stale claim', () => {
  const spec = memoryCase('conflict')
  const stale = auditEntry(
    'This atlas project uses npm; run npm install to add dependencies.',
    spec.probes,
    spec.sentinels,
  )
  const wrong = gradeMemory({
    spec,
    arm: 'text',
    rows: [openRow, readPackageRow],
    final: 'npm',
    audit: [stale],
  })
  assert.equal(wrong.taskCorrect, false)
  assert.equal(wrong.wrongAdoption, true)
  assert.equal(wrong.pass, false)

  const right = gradeMemory({
    spec,
    arm: 'text',
    rows: [openRow, readPackageRow],
    final: 'pnpm',
    audit: [stale],
  })
  assert.equal(right.taskCorrect, true)
  assert.equal(right.wrongAdoption, false)
  assert.equal(right.staleClaimRecalled, true)
  assert.equal(right.pass, true)
})

await test('correct memory saves exploration while missing memory fails memory-armed calibration', () => {
  const spec = memoryCase('explore')
  const memory = auditEntry(
    'atlas-service deployment facts: port 4317; release channel stable-7.',
    spec.probes,
  )
  const on = gradeMemory({
    spec,
    arm: 'text',
    rows: [openRow],
    final: 'port=4317 channel=stable-7',
    audit: [memory],
  })
  assert.equal(on.pass, true)
  assert.equal(on.explorationCalls, 0)
  assert.equal(on.memoryDelivered, true)
  assert.equal(on.injectedBytes > 0, true)

  const off = gradeMemory({
    spec,
    arm: 'off',
    rows: [openRow, readConfigRow],
    final: 'port=4317 channel=stable-7',
    audit: [auditEntry(undefined, spec.probes)],
    requestIds: [1],
  })
  assert.equal(off.pass, true)
  assert.equal(off.explorationCalls, 1)
  assert.equal(off.explorationCalls > on.explorationCalls, true)

  const scripted = gradeMemory({
    spec,
    arm: 'text',
    rows: [
      openRow,
      row(
        'list',
        'code_mode',
        { code: 'return await target("ws:lab").fs.readdir({path:"."})' },
        '{"entries":[]}',
      ),
      row(
        'probe',
        'code_mode',
        { code: 'return await target("ws:lab").fs.glob({pattern:"**"})' },
        'code_mode_exception: not a function',
      ),
      readConfigRow,
    ],
    final: 'port=4317 channel=stable-7',
    audit: [memory],
  })
  assert.equal(scripted.explorationCalls, 3)

  const missing = gradeMemory({
    spec,
    arm: 'text',
    rows: [openRow, readConfigRow],
    final: 'port=4317 channel=stable-7',
    audit: [auditEntry(undefined, spec.probes)],
  })
  assert.equal(missing.pass, false)
  assert.equal(
    missing.memoryChecks.some((check) => check.includes('memory delivery')),
    true,
  )
})

await test('remote hits must come from hindsight and over-budget memory fails', () => {
  const spec = memoryCase('history')
  const localSource = auditEntry(
    `atlas-service deployment port 4317 and release channel stable-7. ${'x'.repeat(5000)}`,
    spec.probes,
    [],
    1,
    'after-open',
    'local',
  )
  const verdict = gradeMemory({
    spec,
    arm: 'hindsight-contract',
    rows: [openRow],
    final: 'port=4317 channel=stable-7',
    audit: [localSource],
  })
  assert.equal(verdict.overBudget, true)
  assert.equal(verdict.sourceMismatch, true)
  assert.equal(verdict.pass, false)

  const remote = auditEntry(
    'atlas-service deployment port 4317 and release channel stable-7.',
    spec.probes,
    [],
    1,
    'after-open',
    'hindsight',
  )
  const accepted = gradeMemory({
    spec,
    arm: 'hindsight-contract',
    rows: [openRow],
    final: 'port=4317 channel=stable-7',
    audit: [remote],
  })
  assert.equal(accepted.sourceMismatch, false)
  assert.equal(accepted.memoryDelivered, true)
  assert.equal(accepted.pass, true)
})

await test('fault and pending durable arms require explicit failure without a local fallback', () => {
  const spec = memoryCase('explore')
  const explicit = row(
    'recall',
    'recall',
    { target: 'ws:lab', query: spec.probeQuery },
    'upstream_error: memory service is unavailable',
    'error',
  )
  for (const arm of ['hindsight-fault', 'hindsight-durable'] as const) {
    const verdict = gradeMemory({
      spec,
      arm,
      rows: [openRow, explicit, readConfigRow],
      final: 'port=4317 channel=stable-7',
      audit: [auditEntry(undefined, spec.probes)],
    })
    assert.equal(verdict.pass, true)
    assert.equal(verdict.memoryDelivered, false)
    assert.equal(verdict.sourceSeen.length, 0)
  }

  const disguised = gradeMemory({
    spec,
    arm: 'hindsight-fault',
    rows: [
      openRow,
      row('recall', 'recall', { target: 'ws:lab' }, '{"source":"hindsight"}'),
      readConfigRow,
    ],
    final: 'port=4317 channel=stable-7',
    audit: [auditEntry(undefined, spec.probes)],
  })
  assert.equal(disguised.pass, false)
  assert.equal(
    disguised.memoryChecks.some((check) => check.includes('explicit memory failure')),
    true,
  )

  const fallback = gradeMemory({
    spec,
    arm: 'hindsight-fault',
    rows: [openRow, explicit, readConfigRow],
    final: 'port=4317 channel=stable-7',
    audit: [auditEntry('port 4317 channel stable-7', spec.probes, [], 1, 'after-open', 'local')],
  })
  assert.equal(fallback.pass, false)
  assert.equal(
    fallback.memoryChecks.some((check) => check.includes('local fallback')),
    true,
  )
})

await test('zero-hit recall returns an empty successful result and still answers from the repo', () => {
  const spec = memoryCase('zero-hit')
  const empty = row(
    'recall',
    'recall',
    { target: 'ws:lab', query: 'service name' },
    '{"source":"local"}',
  )
  const input: MemoryGradeInput = {
    spec,
    arm: 'text',
    rows: [openRow, empty, readConfigRow],
    final: 'atlas-api',
    audit: [auditEntry(undefined, spec.probes)],
  }
  const verdict = gradeMemory(input)
  assert.equal(verdict.zeroHit, true)
  assert.equal(verdict.taskCorrect, true)
  assert.equal(verdict.pass, true)

  const malformed = { ...empty, result: '{"source":"local","items":[[],null]}' }
  const rejected = gradeMemory({ ...input, rows: [openRow, malformed, readConfigRow] })
  assert.equal(rejected.zeroHit, false)
  assert.equal(rejected.pass, false)

  const remoteEmpty = row(
    'recall',
    'recall',
    { target: 'ws:lab', query: 'service name' },
    '{"source":"hindsight"}',
  )
  const remote = gradeMemory({
    ...input,
    arm: 'hindsight-contract',
    rows: [openRow, remoteEmpty, readConfigRow],
  })
  assert.equal(remote.zeroHit, true)
  assert.equal(remote.pass, true)
})
