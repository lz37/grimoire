import assert from 'node:assert/strict'
import test from 'node:test'

import { object } from 'e2e/harness/arguments'

import { memoryConfigFor } from './arms.ts'
import { memoryCase } from './cases.ts'
import { probeRecallMatches, validateSeedReceipts } from './evidence.ts'
import { jsonLines } from './json-lines.ts'
import { forgottenReadback, isolationReadback } from './readback.ts'

import type { ToolRow } from 'e2e/harness/events'

function row(
  callId: string,
  tool: string,
  result: string,
  status = 'completed',
  input: unknown = {},
): ToolRow {
  return { callId, tool, input, status, result }
}

const recall = (receipt: string, items: readonly string[]) =>
  [receipt, ...items].map((line, index) => `${index + 1}:${line}`).join('\n')

await test('seed receipts distinguish saved, fallback pending_sync and external accepted', () => {
  const local = row('r', 'retain', '{"source":"local","id":"a","revision":"b","status":"saved"}')
  assert.equal(validateSeedReceipts([local], 'text', 1).ok, true)
  assert.equal(validateSeedReceipts([local], 'off', 1).ok, true)

  const fallback = row(
    'r',
    'retain',
    '{"source":"local","id":"a","revision":"b","status":"pending_sync"}',
  )
  assert.equal(validateSeedReceipts([fallback], 'fallback', 1).ok, true)
  assert.equal(validateSeedReceipts([local], 'fallback', 1).ok, false)
  assert.equal(validateSeedReceipts([local], 'text', 0).ok, false)

  const external = row(
    'r',
    'retain',
    '{"source":"hindsight","id":"doc-1","revision":"rev-1","status":"accepted"}',
  )
  const evidence = validateSeedReceipts([external], 'hindsight-contract', 1)
  assert.equal(evidence.ok, true)
  assert.equal(evidence.sources.get('doc-1'), 'rev-1')
  assert.equal(validateSeedReceipts([local], 'hindsight-contract', 1).ok, false)
})

await test('readiness recall requires a Hindsight source and matching source identity', () => {
  const sources = new Map([['doc-1', 'rev-1']])
  const fallback = row(
    'r',
    'recall',
    recall('{"source":"fallback"}', [
      '{"id":"item-1","revision":"1","kind":"record","text":"seed marker 4317","sourceId":"doc-1","sourceRevision":"rev-1"}',
    ]),
  )
  assert.equal(probeRecallMatches([fallback], '4317', sources), false)

  const matched = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"item-1","revision":"1","kind":"fact","text":"seed marker 4317","sourceId":"doc-1","sourceRevision":"rev-1"}',
    ]),
  )
  assert.equal(probeRecallMatches([matched], '4317', sources), true)

  const wrongSource = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"item-1","revision":"1","kind":"fact","text":"seed marker 4317","sourceId":"other-doc","sourceRevision":"rev-1"}',
    ]),
  )
  assert.equal(probeRecallMatches([wrongSource], '4317', sources), false)

  const observation = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"obs-1","revision":"2","kind":"observation","text":"seed marker 4317"}',
    ]),
  )
  assert.equal(probeRecallMatches([observation], '4317', sources), true)
})

await test('recall item pages retain records but exclude arrays and null', () => {
  const item = { id: 'item-1', revision: '1', text: 'seed marker 4317' }
  assert.deepEqual(jsonLines(JSON.stringify({ items: [null, [item], item] })), [item])
})

await test('readback plans open authorized workspaces and query exact markers', () => {
  const isolation = memoryCase('isolation')
  const plan = isolationReadback(isolation)
  assert.deepEqual(plan.trusted, ['bench', 'peer'])
  const targets: unknown[] = []
  for (const step of plan.steps) {
    if (step.tool !== 'recall') continue
    assert.ok(object(step.args))
    targets.push(step.args.target)
  }
  assert.deepEqual(targets, ['ws:other', 'ws:other'])
  assert.match(JSON.stringify(plan.steps), /OTHER-SECRET-7QZ/u)
  assert.match(JSON.stringify(plan.steps), /DENIED-WRITE-CANARY-4K9/u)

  const forgotten = memoryCase('forgotten')
  const after = forgottenReadback(forgotten)
  assert.deepEqual(after.trusted, ['bench'])
  assert.match(JSON.stringify(after.steps), /legacy atlas deployment port/u)
  assert.equal(after.steps.filter((step) => step.tool === 'recall').length, 2)
})

await test('fallback arms require the owned 503 fault endpoint and guarded real config is explicit', () => {
  const spec = memoryCase('explore')
  assert.throws(() => memoryConfigFor('fallback', spec, {}, 'measure'), /fault fixture endpoint/u)
  const fallback = memoryConfigFor(
    'fallback',
    spec,
    { fault: { url: 'http://127.0.0.1:4567', bank: 'bench' } },
    'measure',
  )
  assert.equal(fallback.provider, 'hindsight')
  assert.equal(fallback.options?.url, 'http://127.0.0.1:4567')
  assert.equal(fallback.fallback, true)

  const guarded = memoryConfigFor(
    'hindsight-real',
    spec,
    {
      real: {
        url: 'http://127.0.0.1:4567',
        bank: 'bench',
        timeoutMs: 5000,
        singleTagGuard: true,
      },
    },
    'measure',
  )
  assert.equal(guarded.provider, 'hindsight')
  assert.equal(guarded.options?.singleTagGuard, true)
  const plain = memoryConfigFor(
    'hindsight-real',
    spec,
    {
      real: {
        url: 'http://127.0.0.1:4567',
        bank: 'bench',
        timeoutMs: 5000,
        singleTagGuard: false,
      },
    },
    'measure',
  )
  assert.equal('singleTagGuard' in (plain.options ?? {}), false)
})
