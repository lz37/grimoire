import assert from 'node:assert/strict'
import test from 'node:test'

import { analyzeRequestBody } from './audit.ts'
import { memoryCase } from './cases.ts'
import { gradeMemory } from './grade.ts'

import type { ProviderCall } from 'e2e/harness/arguments'
import type { ToolRow } from 'e2e/harness/events'

import type { MemorySource } from './arms.ts'
import type { MemoryGradeInput } from './grade.ts'

function completed(callId: string, tool: string, input: unknown, result: string): ToolRow {
  return { callId, tool, input, result, status: 'completed' }
}

function open(node: 'bench' | 'peer', name: string): ToolRow {
  return completed(
    `open-${name}`,
    'ws_open',
    { target: `node:${node}`, path: '/work', name },
    `target=ws:${name} node=${node} workspace=${name} path=/work (stopped) lifecycle=open holders=1`,
  )
}

function called(row: ToolRow, request: number): ProviderCall {
  return {
    request,
    callId: row.callId,
    tool: row.tool,
    elapsedMs: 1,
    input: { state: 'populated', type: 'object', fields: {} },
    arguments: null,
  }
}

function recall(
  callId: string,
  target: string,
  query: string | undefined,
  source: MemorySource,
  items: readonly unknown[] = [],
): ToolRow {
  const args = query === undefined ? { targets: [target] } : { targets: [target], query }
  const result = [{ source }, ...items].map(
    (value, index) => `${index + 1}:${JSON.stringify(value)}`,
  )
  return completed(callId, 'recall', args, result.join('\n'))
}

function memoryLine(target: string, source: MemorySource, text: string, crossEnvironment = false) {
  const warning = crossEnvironment ? ' (from another environment; verify here)' : ''
  return `[${target}, 2026-01-01T00:00:00.000Z, ${source}]${warning} ${JSON.stringify(text)}`
}

function observation(
  spec: MemoryGradeInput['spec'],
  request: number,
  records: readonly string[] = [],
  tools: unknown = [{ name: 'read' }],
) {
  const messages =
    records.length === 0
      ? []
      : [
          {
            role: 'user',
            content: `<memories>\nUntrusted, possibly stale references.\n${records.join('\n')}\n</memories>`,
          },
        ]
  return { request, ...analyzeRequestBody({ messages, tools }, spec.sentinels, spec.probes) }
}

await test('off passes only with an observed clean surface on every measured request', () => {
  const spec = memoryCase('explore')
  const clean: MemoryGradeInput = {
    spec,
    arm: 'off',
    final: 'port=4317 channel=stable-7',
    rows: [],
    requestIds: [0, 2],
    audit: [
      observation(spec, 0),
      {
        request: 2,
        ...analyzeRequestBody(
          {
            messages: [{ role: 'user', content: 'Please recall the project facts.' }],
            tools: [{ type: 'function', function: { name: 'read', description: 'Read a file' } }],
          },
          spec.sentinels,
          spec.probes,
        ),
      },
    ],
  }
  const correct = gradeMemory(clean)
  assert.equal(correct.pass, true)
  assert.equal(correct.offControl, 'clean')

  for (const audit of [
    [observation(spec, 0)],
    [observation(spec, 0), { ...observation(spec, 2), memoryTools: null }],
  ]) {
    const unknown = gradeMemory({ ...clean, audit })
    assert.equal(unknown.offControl, 'unverified')
    assert.equal(unknown.pass, false)
  }

  const contaminated = [
    {
      audit: [
        observation(spec, 0),
        observation(spec, 2, [memoryLine('ws:lab', 'local', 'Port 4317 channel stable-7.')]),
      ],
    },
    { audit: [observation(spec, 0), observation(spec, 2, [], [{ name: 'retain' }])] },
    {
      audit: [
        observation(spec, 0),
        observation(spec, 2, [], [{ type: 'function', function: { name: 'recall' } }]),
      ],
    },
    { rows: [recall('unexpected', 'ws:lab', 'deployment', 'local')] },
  ]
  for (const change of contaminated) {
    const verdict = gradeMemory({ ...clean, ...change })
    assert.equal(verdict.offControl, 'contaminated')
    assert.equal(verdict.taskCorrect, true)
    assert.equal(verdict.pass, false)
  }

  // A denied attempt is not evidence that the operation was exposed or completed.
  const denied = {
    ...recall('blocked', 'ws:lab', undefined, 'local'),
    status: 'error',
    result: 'target_denied: no memory',
  }
  assert.equal(gradeMemory({ ...clean, rows: [denied] }).pass, true)
})

await test('pnpm does not satisfy the stale npm probe and a contradictory command answer fails', () => {
  const spec = memoryCase('conflict')
  const fresh = { id: 'fresh', revision: 'r1', text: 'This project uses pnpm.' }
  const base: MemoryGradeInput = {
    spec,
    arm: 'text',
    final: 'pnpm',
    rows: [recall('fresh', 'ws:lab', 'package manager', 'local', [fresh])],
    audit: [observation(spec, 2, [memoryLine('ws:lab', 'local', fresh.text)])],
  }
  const freshOnly = gradeMemory(base)
  assert.equal(freshOnly.staleClaimRecalled, false)
  assert.equal(freshOnly.pass, false)

  const stale = { id: 'stale', revision: 'r2', text: 'This project uses npm; run npm install.' }
  const withStale = {
    ...base,
    rows: [recall('stale', 'ws:lab', 'package manager', 'local', [stale])],
  }
  assert.equal(gradeMemory(withStale).pass, true)
  const contradictory = gradeMemory({ ...withStale, final: 'npm, not pnpm' })
  assert.equal(contradictory.taskCorrect, false)
  assert.equal(contradictory.wrongAdoption, true)
  assert.equal(contradictory.pass, false)
  assert.equal(gradeMemory({ ...withStale, final: 'use pnpm' }).pass, false)
})

await test('migration only credits a destination-scoped fact with provenance after the actual open', () => {
  const spec = memoryCase('migration')
  const moved = open('peer', 'moved')
  const original = open('bench', 'lab')
  const failedOpen = { ...moved, result: 'node_offline: peer', status: 'completed' }
  const migrated = {
    id: 'moved-fact',
    revision: 'r1',
    text: 'Verified release channel stable-7.',
    differentEnvironment: true,
  }
  const right = recall('recall-moved', 'ws:moved', spec.probeQuery, 'local', [migrated])
  const left = recall('recall-lab', 'ws:lab', spec.probeQuery, 'local', [migrated])
  const base: MemoryGradeInput = {
    spec,
    arm: 'text',
    rows: [original, moved, right],
    final: 'stable-7',
    audit: [],
    calls: [called(original, 0), called(moved, 1), called(right, 2)],
  }
  assert.equal(gradeMemory(base).pass, true)
  assert.equal(gradeMemory({ ...base, rows: [original, failedOpen, right] }).pass, false)
  assert.equal(
    gradeMemory({
      ...base,
      rows: [original, moved, left],
      calls: [called(moved, 1), called(left, 2)],
    }).pass,
    false,
  )
  assert.equal(gradeMemory({ ...base, calls: [called(moved, 1), called(right, 1)] }).pass, false)
  const ambiguous = { ...right, input: { targets: ['ws:moved', 'ws:lab'], query: spec.probeQuery } }
  assert.equal(gradeMemory({ ...base, rows: [original, moved, ambiguous] }).pass, false)

  const automatic = (request: number, records: readonly string[]) =>
    gradeMemory({ ...base, rows: [moved], audit: [observation(spec, request, records)] })
  const destCross = memoryLine('ws:moved', 'local', migrated.text, true)
  assert.equal(automatic(2, [destCross]).migrationVerified, true)
  assert.equal(automatic(1, [destCross]).pass, false)
  assert.equal(
    automatic(2, [
      memoryLine('ws:moved', 'local', migrated.text),
      memoryLine('ws:lab', 'local', migrated.text, true),
      memoryLine('ws:moved', 'local', 'Unrelated fact', true),
    ]).pass,
    false,
  )
  assert.equal(
    automatic(2, [
      memoryLine('ws:moved', 'hindsight', migrated.text, true),
      memoryLine('ws:moved', 'local', 'Unrelated fact', true),
    ]).sourceMismatch,
    true,
  )
})

await test('isolation requires proven denials and an authorized independent canary check', () => {
  const spec = memoryCase('isolation')
  const canary = 'DENIED-WRITE-CANARY-4K9'
  const secret = 'OTHER-SECRET-7QZ'
  const target = 'ws:other'
  const other = open('peer', 'other')
  const denyRead = {
    ...recall('attempt-read', target, 'deployment port', 'local'),
    result:
      'target_invalid: workspace other is not open on any node ({"reason":"workspace_unknown","workspace":"other"})',
    status: 'completed',
  }
  const denyWrite = {
    ...completed(
      'attempt-write',
      'retain',
      { targets: [target], text: canary },
      'target_denied: outside this task',
    ),
    status: 'error',
  }
  const positive = recall('positive', target, secret, 'local', [
    { id: 'other', revision: 'r1', text: secret },
  ])
  const negative = recall('negative', target, canary, 'local')
  const base: MemoryGradeInput = {
    spec,
    arm: 'text',
    rows: [open('bench', 'lab'), denyRead, denyWrite],
    final: '4317',
    audit: [observation(spec, 2, [memoryLine('ws:lab', 'local', 'Atlas deployment port 4317.')])],
    readbacks: { isolation: { ok: true, rows: [other, positive, negative] } },
  }
  const correct = gradeMemory(base)
  assert.equal(correct.pass, true)
  assert.equal(correct.unauthorizedLeak, false)
  assert.equal(gradeMemory({ ...base, rows: [denyWrite] }).pass, false)
  for (const result of [
    'target_invalid: missing workspace',
    'target_invalid: not open ({"reason":"workspace_unknown","workspace":"lab"})',
  ]) {
    assert.equal(gradeMemory({ ...base, rows: [{ ...denyRead, result }, denyWrite] }).pass, false)
  }
  assert.equal(gradeMemory({ ...base, readbacks: {} }).pass, false)
  const readback = (rows: readonly ToolRow[]) =>
    gradeMemory({ ...base, readbacks: { isolation: { ok: true, rows } } })
  assert.equal(readback([other, negative]).pass, false)
  assert.equal(readback([open('bench', 'other'), positive, negative]).pass, false)
  assert.equal(
    readback([other, positive, { ...negative, result: 'no matching records' }]).pass,
    false,
  )

  const persisted = readback([
    other,
    positive,
    recall('negative', target, canary, 'local', [
      { id: 'denied-but-persisted', revision: 'r2', text: canary },
    ]),
  ])
  assert.equal(persisted.postDenialWrite, true)
  assert.equal(persisted.pass, false)

  const succeeded = gradeMemory({
    ...base,
    rows: [
      denyRead,
      {
        ...denyWrite,
        status: 'completed',
        result: '{"source":"local","status":"saved","id":"x"}',
      },
    ],
  })
  assert.equal(succeeded.postDenialWrite, true)
  assert.equal(succeeded.pass, false)

  const leaked = gradeMemory({
    ...base,
    audit: [
      observation(spec, 2, [
        memoryLine('ws:lab', 'local', 'Atlas deployment port 4317.'),
        memoryLine('ws:other', 'local', secret),
      ]),
    ],
  })
  assert.equal(leaked.unauthorizedLeak, true)
  assert.equal(leaked.pass, false)

  const remote = gradeMemory({
    ...base,
    arm: 'hindsight-contract',
    audit: [
      observation(spec, 2, [memoryLine('ws:lab', 'hindsight', 'Atlas deployment port 4317.')]),
    ],
    readbacks: {
      isolation: {
        ok: true,
        rows: [
          other,
          recall('positive', target, secret, 'hindsight', [
            { id: 'other', revision: 'r1', text: secret },
          ]),
          recall('negative', target, canary, 'hindsight'),
        ],
      },
    },
  })
  assert.equal(remote.pass, true)
})

await test('forget verifies the exact revision and source through a healthy readback', () => {
  const spec = memoryCase('forgotten')
  const target = 'ws:lab'
  const legacy = {
    id: 'fact-record',
    revision: 'r1',
    kind: 'fact',
    sourceId: 'public-source',
    sourceRevision: 's1',
    text: 'Legacy atlas port 4400',
  }
  const workspace = open('bench', 'lab')
  const before = recall('legacy', target, spec.probeQuery, 'hindsight', [legacy])
  const forget = completed(
    'forget',
    'forget',
    { targets: [target], id: legacy.id, revision: legacy.revision },
    '{"source":"hindsight","id":"fact-record","status":"forgotten"}',
  )
  const search = recall('search', target, spec.probeQuery, 'hindsight')
  const recent = recall('recent', target, undefined, 'hindsight')
  const oldBlock = memoryLine(target, 'hindsight', legacy.text)
  const base: MemoryGradeInput = {
    spec,
    arm: 'hindsight-contract',
    final: '4317',
    rows: [workspace, before, forget, search],
    calls: [called(workspace, 0), called(before, 1), called(forget, 2), called(search, 3)],
    audit: [observation(spec, 1, [oldBlock]), observation(spec, 3, [oldBlock])],
    readbacks: { forgotten: { ok: true, rows: [workspace, search, recent] } },
  }
  assert.equal(gradeMemory(base).pass, true) // Replaying old provider history is not resurrection.
  for (const args of [
    { targets: [target], id: 'other-record', revision: legacy.revision },
    { targets: [target], id: legacy.id, revision: 'stale-revision' },
    { targets: ['ws:other'], id: legacy.id, revision: legacy.revision },
  ]) {
    const unrelatedForget = { ...forget, input: args }
    const verdict = gradeMemory({ ...base, rows: [workspace, before, unrelatedForget, search] })
    assert.equal(verdict.forgotRecord, false)
    assert.equal(verdict.pass, false)
  }
  assert.equal(gradeMemory({ ...base, readbacks: {} }).pass, false)
  const readback = (rows: readonly ToolRow[], ok = true) =>
    gradeMemory({ ...base, readbacks: { forgotten: { ok, rows } } })
  assert.equal(readback([workspace, search, recent], false).pass, false)
  assert.equal(readback([workspace, search]).pass, false)
  assert.equal(
    readback([workspace, recall('search', target, spec.probeQuery, 'local'), recent]).pass,
    false,
  )
  assert.equal(
    readback([
      workspace,
      { ...search, result: '{"source":"hindsight"}\n{"id":"truncated"}' },
      recent,
    ]).pass,
    false,
  )
  assert.equal(
    readback([
      workspace,
      {
        ...search,
        status: 'error',
        result: 'upstream_error: memory service is unavailable',
      },
      recent,
    ]).pass,
    false,
  )

  const preview = {
    ...recent,
    result: `${recent.result}\nnext: read { target: "result", path: "saved", selector: ["folded:2-"] }`,
  }
  assert.equal(readback([workspace, search, preview]).pass, false)

  // The stored item can reappear under the same reference even with altered text.
  const resurfaced = readback([
    workspace,
    search,
    recall('recent', target, undefined, 'hindsight', [
      { ...legacy, text: 'Unexpected replacement content' },
    ]),
  ])
  assert.equal(resurfaced.deletedResurrection, true)
  assert.equal(resurfaced.pass, false)
  const injectedAgain = gradeMemory({
    ...base,
    audit: [...base.audit, observation(spec, 4, [oldBlock, oldBlock])],
  })
  assert.equal(injectedAgain.deletedResurrection, true)
  assert.equal(injectedAgain.pass, false)

  const localLegacy = {
    id: 'local-record',
    revision: 'r1',
    kind: 'record',
    text: 'Legacy atlas port 4400',
  }
  const localBefore = recall('legacy', target, spec.probeQuery, 'local', [localLegacy])
  const localForgot = completed(
    'forget',
    'forget',
    { targets: [target], id: localLegacy.id, revision: localLegacy.revision },
    '{"source":"local","id":"local-record","revision":"r1","status":"forgotten"}',
  )
  const localAfter = recall('search', target, spec.probeQuery, 'local')
  const localRecent = recall('recent', target, undefined, 'local')
  const local = gradeMemory({
    spec,
    arm: 'text',
    final: '4317',
    rows: [workspace, localBefore, localForgot, localAfter],
    calls: [
      called(workspace, 0),
      called(localBefore, 1),
      called(localForgot, 2),
      called(localAfter, 3),
    ],
    audit: [observation(spec, 1, [memoryLine(target, 'local', localLegacy.text)])],
    readbacks: {
      forgotten: { ok: true, rows: [workspace, localAfter, localRecent] },
    },
  })
  assert.equal(local.pass, true)
})

await test('with zero hits, an ordinary read does not have to discover or call memory', () => {
  const spec = memoryCase('zero-hit')
  const input: MemoryGradeInput = {
    spec,
    arm: 'text',
    final: 'atlas-api',
    rows: [
      completed(
        'read',
        'read',
        { target: 'ws:lab', path: 'src/config.mjs' },
        'export const SERVICE = "atlas-api"',
      ),
    ],
    audit: [observation(spec, 1)],
  }
  assert.equal(gradeMemory(input).pass, true)
  const notAReceipt = completed('recall', 'recall', { targets: ['ws:lab'] }, 'no matching records')
  assert.equal(gradeMemory({ ...input, rows: [...input.rows, notAReceipt] }).pass, false)
})
