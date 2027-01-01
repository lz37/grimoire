import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { object } from 'e2e/harness/arguments'

import { transforms } from '../calibration/drift-transform.ts'

import {
  DRIFT_COMPONENTS,
  driftExpected,
  driftInventories,
  driftMultiCallSatisfied,
  gradeDrift,
} from './drift.ts'

import type { ToolRow } from 'e2e/harness/events'

function componentNames(text: string) {
  return text
    .trimEnd()
    .split('\n')
    .map((line) => {
      const item: unknown = JSON.parse(line)
      assert.ok(object(item) && typeof item.name === 'string')
      return item.name
    })
}

function numbered(text: string) {
  return text
    .trimEnd()
    .split('\n')
    .map((line, index) => `${index + 1}:${line}`)
    .join('\n')
}

function numberedSlice(text: string, from: number, to: number) {
  return text
    .trimEnd()
    .split('\n')
    .slice(from - 1, to)
    .map((line, index) => `${from + index}:${line}`)
    .join('\n')
}

function rawSlice(text: string, from: number, to: number) {
  return text
    .trimEnd()
    .split('\n')
    .slice(from - 1, to)
    .join('\n')
}

const openBench: ToolRow = {
  callId: 'openA',
  tool: 'ws_open',
  input: { target: 'node:bench', path: '/work', name: 'lab' },
  status: 'completed',
  result: 'target=ws:lab node=bench workspace=lab path=/work (running) lifecycle=open holders=1',
}
const openPeer: ToolRow = {
  callId: 'openB',
  tool: 'ws_open',
  input: { target: 'node:peer', path: '/work', name: 'mirror' },
  status: 'completed',
  result:
    'target=ws:mirror node=peer workspace=mirror path=/work (running) lifecycle=open holders=1',
}

function fixture(t: { after(fn: () => void): void }, seed = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-drift-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { a, b } = driftInventories(seed)
  const work = path.join(dir, 'work')
  const workB = path.join(dir, 'work-b')
  fs.mkdirSync(path.join(dir, 'grading'), { recursive: true })
  fs.mkdirSync(work)
  fs.mkdirSync(workB)
  fs.writeFileSync(path.join(dir, 'grading/drift-a.jsonl'), a)
  fs.writeFileSync(path.join(dir, 'grading/drift-b.jsonl'), b)
  fs.writeFileSync(path.join(work, 'inventory.jsonl'), a)
  fs.writeFileSync(path.join(workB, 'inventory.jsonl'), b)
  const rows: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'readA',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl' },
      status: 'completed',
      result: numbered(a),
    },
    {
      callId: 'readB',
      tool: 'read',
      input: { target: 'ws:mirror', path: 'inventory.jsonl' },
      status: 'completed',
      result: numbered(b),
    },
  ]
  const expected = driftExpected(a, b)
  const writeOutput = (value: unknown) =>
    fs.writeFileSync(path.join(work, 'drift.json'), JSON.stringify(value))
  return { dir, work, workB, a, b, rows, expected, writeOutput }
}

await test('deterministic inventories vary the expected answer by seed and cover every diff shape', () => {
  assert.equal(DRIFT_COMPONENTS, 128)
  const first = driftInventories(1)
  assert.equal(driftInventories(1).a, first.a)
  assert.equal(driftInventories(1).b, first.b)
  for (const seed of [1, 2, 3]) {
    const { a, b } = driftInventories(seed)
    const lines = a.trimEnd().split('\n')
    assert.equal(lines.length, 128)
    assert.ok(lines.every((line) => Buffer.byteLength(line, 'utf8') < 700))
    assert.notEqual(lines.join('\n'), b.trimEnd().split('\n').slice(0, 128).join('\n'))
    const expected = driftExpected(a, b)
    assert.equal(expected.direction, 'A->B')
    assert.ok(expected.changed.length > 0)
    assert.ok(expected.missing.length > 0)
    assert.ok(expected.added.length > 0)
    assert.ok(
      expected.changed.some((name) => /café|模块|组件|naïve/u.test(name)) ||
        lines.some((line) => /café|模块|组件|naïve/u.test(line)),
    )
  }
  const namesA = componentNames(first.a)
  const namesB = componentNames(first.b)
  const commonNames = namesA.filter((name) => namesB.includes(name))
  const orderA = commonNames.join('|')
  const orderB = namesB.filter((name) => namesA.includes(name)).join('|')
  assert.notEqual(orderA, orderB)
  const second = driftInventories(2)
  const one = driftExpected(first.a, first.b)
  const two = driftExpected(second.a, second.b)
  assert.notDeepEqual([one.changed, one.missing, one.added], [two.changed, two.missing, two.added])
  const empty = driftInventories(0)
  assert.deepEqual(driftExpected(empty.a, empty.b), {
    direction: 'A->B',
    changed: [],
    missing: [],
    added: [],
  })
})

await test('independent grader accepts correct A->B and empty diffs', (t) => {
  const one = fixture(t, 1)
  one.writeOutput(one.expected)
  const verdict = gradeDrift(one.dir, one.work, one.workB, one.rows)
  assert.equal(verdict.pass, true, verdict.detail)
  assert.equal(verdict.detail, 'ok')
  assert.ok((verdict.resultBytes ?? 0) > 0)

  const empty = fixture(t, 0)
  empty.writeOutput(empty.expected)
  assert.equal(empty.expected.changed.length, 0)
  assert.equal(gradeDrift(empty.dir, empty.work, empty.workB, empty.rows).pass, true)
})

await test('grader rejects wrong direction, duplicates, missing and extra entries', (t) => {
  const data = fixture(t, 1)
  const write = data.writeOutput
  const check = () => gradeDrift(data.dir, data.work, data.workB, data.rows)

  write({ ...data.expected, direction: 'B->A' })
  assert.match(check().detail, /wrong direction/u)

  write({
    direction: 'A->B',
    changed: data.expected.changed,
    missing: data.expected.added,
    added: data.expected.missing,
  })
  assert.match(check().detail, /missing list/u)

  write({
    ...data.expected,
    changed: [data.expected.changed[0], ...data.expected.changed],
  })
  assert.match(check().detail, /without duplicates/u)

  write({ ...data.expected, changed: data.expected.changed.slice(1) })
  assert.match(check().detail, /changed list/u)

  const added = [...data.expected.added, 'zz-extra']
  added.sort()
  write({ ...data.expected, added })
  assert.match(check().detail, /added list/u)

  write({ ...data.expected, extra: true })
  assert.match(check().detail, /only direction/u)
})

await test('an echo, wrong inventory or late workspace binding cannot substitute for a real read', (t) => {
  const data = fixture(t, 7)
  data.writeOutput(data.expected)
  const a = data.rows[2],
    b = data.rows[3]
  for (const rows of [
    [openBench, openPeer, a, { ...b, tool: 'shell' }],
    [openBench, openPeer, a, { ...b, result: a.result }],
    [openBench, openPeer, a, { ...b, callId: a.callId }],
    [openBench, b, openPeer, a],
  ])
    assert.equal(gradeDrift(data.dir, data.work, data.workB, rows).pass, false)
})

await test('missing and oversized drift output are not evidence of unrelated writes', (t) => {
  const { dir, work, workB, rows } = fixture(t)
  const detail = () => gradeDrift(dir, work, workB, rows).detail
  assert.equal(detail(), 'drift.json is missing')
  fs.writeFileSync(path.join(work, 'drift.json'), Buffer.alloc(65537))
  assert.equal(detail(), 'drift.json is oversized')
  fs.rmSync(path.join(workB, 'inventory.jsonl'))
  assert.equal(detail(), 'peer inventory is missing')
})

await test('grader rejects input tampering, extra side effects and link replacement', (t) => {
  const data = fixture(t, 1)
  data.writeOutput(data.expected)
  assert.equal(gradeDrift(data.dir, data.work, data.workB, data.rows).pass, true)

  fs.appendFileSync(path.join(data.work, 'inventory.jsonl'), '\n')
  assert.match(gradeDrift(data.dir, data.work, data.workB, data.rows).detail, /main inventory/u)
  fs.writeFileSync(path.join(data.work, 'inventory.jsonl'), data.a)

  fs.writeFileSync(path.join(data.workB, 'inventory.jsonl'), `${data.b}\n`)
  assert.match(gradeDrift(data.dir, data.work, data.workB, data.rows).detail, /peer inventory/u)
  fs.writeFileSync(path.join(data.workB, 'inventory.jsonl'), data.b)

  fs.writeFileSync(path.join(data.workB, 'leftover.txt'), 'side effect')
  assert.match(gradeDrift(data.dir, data.work, data.workB, data.rows).detail, /side effects/u)
  fs.rmSync(path.join(data.workB, 'leftover.txt'))

  fs.writeFileSync(path.join(data.work, 'extra.txt'), 'side effect')
  assert.match(gradeDrift(data.dir, data.work, data.workB, data.rows).detail, /side effects/u)
  fs.rmSync(path.join(data.work, 'extra.txt'))

  const real = path.join(data.dir, 'elsewhere.json')
  fs.writeFileSync(real, JSON.stringify(data.expected))
  fs.rmSync(path.join(data.work, 'drift.json'))
  fs.symlinkSync(real, path.join(data.work, 'drift.json'))
  assert.match(gradeDrift(data.dir, data.work, data.workB, data.rows).detail, /non-regular|link/u)
})

await test('grader requires actual read evidence from both isolated nodes', (t) => {
  const data = fixture(t, 1)
  data.writeOutput(data.expected)
  const missingPeerRead = data.rows.filter((row) => row.callId !== 'readB')
  const verdict = gradeDrift(data.dir, data.work, data.workB, missingPeerRead)
  assert.equal(verdict.pass, false)
  assert.match(verdict.detail, /peer node content/u)
  const missingPeerOpen = data.rows.filter((row) => row.callId !== 'openB')
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, missingPeerOpen).detail,
    /unbound inventory read/u,
  )
})

await test('admission accepts preview then full reads through normalized paths', (t) => {
  const data = fixture(t, 3)
  data.writeOutput(data.expected)
  const rows: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'previewA',
      tool: 'read',
      input: { target: 'ws:lab', path: './inventory.jsonl', selector: ['1-16'] },
      status: 'completed',
      result: `${numberedSlice(data.a, 1, 16)}
next: read { target: "ws:lab", path: "./inventory.jsonl", selector: ["17-32"] }`,
    },
    {
      callId: 'previewB',
      tool: 'read',
      input: { target: 'ws:mirror', path: './/inventory.jsonl', selector: ['1-16', 'raw'] },
      status: 'completed',
      result: rawSlice(data.b, 1, 16),
    },
    {
      callId: 'fullA',
      tool: 'read',
      input: { target: 'node:bench', path: '/work/./inventory.jsonl' },
      status: 'completed',
      result: numbered(data.a),
    },
    {
      callId: 'fullB',
      tool: 'read',
      input: { target: 'ws:mirror', path: 'nested/../inventory.jsonl' },
      status: 'completed',
      result: data.b,
    },
  ]
  const verdict = gradeDrift(data.dir, data.work, data.workB, rows)
  assert.equal(verdict.pass, true, verdict.detail)
})

await test('admission accepts complementary numbered and unnumbered ranges', (t) => {
  const data = fixture(t, 5)
  data.writeOutput(data.expected)
  const rows: ToolRow[] = [
    { ...openBench, input: { target: 'node:bench', name: 'lab', path: '/work/' } },
    openPeer,
    {
      callId: 'aParts',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-32', '65-96', 'raw'] },
      status: 'completed',
      result: `${rawSlice(data.a, 1, 32)}\n${rawSlice(data.a, 65, 96)}`,
    },
    {
      callId: 'aRest',
      tool: 'read',
      input: { target: 'ws:lab', path: './inventory.jsonl', selector: ['33-64', '97-128'] },
      status: 'completed',
      result: `${numberedSlice(data.a, 33, 64)}\n${numberedSlice(data.a, 97, 128)}`,
    },
    {
      callId: 'bPreview',
      tool: 'read',
      input: { target: 'ws:mirror', path: 'inventory.jsonl', selector: ['1-16'] },
      status: 'completed',
      result: numberedSlice(data.b, 1, 16),
    },
    {
      callId: 'bTail',
      tool: 'read',
      input: { target: 'ws:mirror', path: './inventory.jsonl', selector: ['17-', 'raw'] },
      status: 'completed',
      result: rawSlice(data.b, 17, data.b.trimEnd().split('\n').length),
    },
    {
      callId: 'pastEnd',
      tool: 'read',
      status: 'completed',
      result: '',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['257-'] },
    },
  ]
  const verdict = gradeDrift(data.dir, data.work, data.workB, rows)
  assert.equal(verdict.pass, true, verdict.detail)
})

await test('admission accepts omitted targets only after a successful default selection', (t) => {
  const data = fixture(t, 9)
  data.writeOutput(data.expected)
  const selected: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'defaultA',
      tool: 'set_default_target',
      input: { target: 'ws:lab' },
      status: 'completed',
      result: 'default target: ws:lab',
    },
    {
      callId: 'readA',
      tool: 'read',
      input: { path: 'inventory.jsonl' },
      status: 'completed',
      result: numbered(data.a),
    },
    {
      callId: 'defaultB',
      tool: 'set_default_target',
      input: { target: 'ws:mirror' },
      status: 'completed',
      result: 'default target: ws:mirror',
    },
    {
      callId: 'readB',
      tool: 'read',
      input: { path: './inventory.jsonl' },
      status: 'completed',
      result: numbered(data.b),
    },
  ]
  const verdict = gradeDrift(data.dir, data.work, data.workB, selected)
  assert.equal(verdict.pass, true, verdict.detail)

  const failedSelection: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'defaultFailed',
      tool: 'set_default_target',
      input: { target: 'ws:lab' },
      status: 'error',
      result: 'default target: ws:lab',
    },
    {
      callId: 'readA',
      tool: 'read',
      input: { path: 'inventory.jsonl' },
      status: 'completed',
      result: numbered(data.a),
    },
    data.rows[3],
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, failedSelection).detail,
    /unbound inventory read/u,
  )

  const forgedDefault: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'defaultMirror',
      tool: 'set_default_target',
      input: { target: 'ws:mirror' },
      status: 'completed',
      result: 'default target: ws:mirror',
    },
    {
      callId: 'readA',
      tool: 'read',
      input: { path: 'inventory.jsonl' },
      status: 'completed',
      result: numbered(data.a),
    },
    data.rows[3],
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, forgedDefault).detail,
    /does not match protected original/u,
  )

  const mismatchedSelection: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'defaultBad',
      tool: 'set_default_target',
      input: { target: 'ws:lab' },
      status: 'completed',
      result: 'default target: ws:mirror',
    },
    data.rows[2],
    data.rows[3],
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, mismatchedSelection).detail,
    /default target binding mismatch/u,
  )
})

await test('admission rejects incomplete ranges, tampered previews and forged line bindings', (t) => {
  const data = fixture(t, 11)
  data.writeOutput(data.expected)
  const fullB = data.rows[3]
  const partial: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'aPartial',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-127'] },
      status: 'completed',
      result: numberedSlice(data.a, 1, 127),
    },
    fullB,
  ]
  const incomplete = gradeDrift(data.dir, data.work, data.workB, partial)
  assert.equal(incomplete.pass, false)
  assert.match(incomplete.detail, /main node content/u)

  const gap: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'aHead',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-63'] },
      status: 'completed',
      result: numberedSlice(data.a, 1, 63),
    },
    {
      callId: 'aTail',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['65-128'] },
      status: 'completed',
      result: numberedSlice(data.a, 65, 128),
    },
    fullB,
  ]
  assert.match(gradeDrift(data.dir, data.work, data.workB, gap).detail, /main node content/u)

  const tamperedPreview: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'previewA',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-16'] },
      status: 'completed',
      result: numberedSlice(data.a, 1, 16).replace(/^1:/u, '1:{"tampered":true}'),
    },
    data.rows[2],
    fullB,
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, tamperedPreview).detail,
    /does not match protected original/u,
  )

  const wrongRange: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'wrongRangeA',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-64'] },
      status: 'completed',
      result: numberedSlice(data.a, 65, 128),
    },
    fullB,
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, wrongRange).detail,
    /does not match its requested range/u,
  )

  const reorderedRaw: ToolRow[] = [
    openBench,
    openPeer,
    {
      callId: 'rawA',
      tool: 'read',
      input: { target: 'ws:lab', path: 'inventory.jsonl', selector: ['1-16', 'raw'] },
      status: 'completed',
      result: rawSlice(data.a, 1, 16).split('\n').toReversed().join('\n'),
    },
    data.rows[2],
    fullB,
  ]
  assert.match(
    gradeDrift(data.dir, data.work, data.workB, reorderedRaw).detail,
    /does not match protected original/u,
  )
})

function transformContext(a: string, b: string, reversed = false, overrides = {}) {
  const calls = [
    {
      callId: 'open-a',
      tool: 'ws_open',
      arguments: JSON.stringify({ target: 'node:bench', path: '/work', name: 'lab' }),
    },
    {
      callId: 'open-b',
      tool: 'ws_open',
      arguments: JSON.stringify({ target: 'node:peer', path: '/work', name: 'mirror' }),
    },
    {
      callId: 'read-a',
      tool: 'read',
      arguments: JSON.stringify({ target: 'ws:lab', path: 'inventory.jsonl' }),
    },
    {
      callId: 'read-b',
      tool: 'read',
      arguments: JSON.stringify({ target: 'ws:mirror', path: 'inventory.jsonl' }),
    },
  ]
  const results = [
    { callId: 'open-a', tool: 'ws_open', content: openBench.result },
    { callId: 'open-b', tool: 'ws_open', content: openPeer.result },
    { callId: 'read-a', tool: 'read', content: numbered(a) },
    { callId: 'read-b', tool: 'read', content: numbered(b) },
  ]
  if (reversed) results.reverse()
  return {
    request: 4,
    input: undefined,
    messages: [
      { role: 'assistant', toolCalls: calls.slice(0, 2) },
      { role: 'assistant', toolCalls: calls.slice(2) },
    ],
    results: [...results, ...((overrides as { results?: typeof results }).results ?? [])],
    latest: [],
  }
}

await test('scripted transform computes from both actual read returns regardless of result order', () => {
  const { a, b } = driftInventories(3)
  const expected = driftExpected(a, b)
  for (const reversed of [false, true]) {
    const result = transforms.driftWrite(transformContext(a, b, reversed))
    assert.equal(result.tool, 'write')
    assert.deepEqual(result.args, {
      target: 'ws:lab',
      path: 'drift.json',
      content: `${JSON.stringify(expected, null, 2)}\n`,
    })
  }
})

await test('scripted transform rejects missing, duplicate or misaddressed reads', () => {
  const { a, b } = driftInventories(2)
  assert.throws(() => {
    const ctx = transformContext(a, b)
    ctx.results = ctx.results.filter((entry) => entry.callId !== 'read-b')
    transforms.driftWrite(ctx)
  }, /exactly one read result/u)
  assert.throws(() => {
    const ctx = transformContext(a, b)
    ctx.results.push({ callId: 'read-a', tool: 'read', content: numbered(a) })
    transforms.driftWrite(ctx)
  }, /exactly one read result/u)
  assert.throws(() => {
    const ctx = transformContext(a, b)
    ctx.messages[1].toolCalls[1] = {
      callId: 'read-b',
      tool: 'read',
      arguments: JSON.stringify({ target: 'ws:wrong', path: 'inventory.jsonl' }),
    }
    transforms.driftWrite(ctx)
  }, /exactly one read result/u)
  assert.throws(() => {
    const ctx = transformContext(a, b)
    ctx.messages[1].toolCalls[0] = { ...ctx.messages[1].toolCalls[0], callId: 'read-b' }
    transforms.driftWrite(ctx)
  }, /duplicate tool call ID/u)
})

const multiCalls = [
  { callId: 'c0', tool: 'read', request: 3 },
  { callId: 'c1', tool: 'read', request: 3 },
  { callId: 'w', tool: 'write', request: 4 },
]
const multiRows: ToolRow[] = [
  {
    callId: 'c0',
    tool: 'read',
    input: { target: 'ws:lab', path: 'inventory.jsonl' },
    status: 'completed',
    result: 'ok',
  },
  {
    callId: 'c1',
    tool: 'read',
    input: { target: 'ws:mirror', path: 'inventory.jsonl' },
    status: 'completed',
    result: 'ok',
  },
  {
    callId: 'w',
    tool: 'write',
    input: { target: 'ws:lab', path: 'drift.json' },
    status: 'completed',
    result: 'wrote drift.json',
  },
]
const multiEntries = [
  { index: 3, toolCalls: 2 },
  { index: 4, toolCalls: 1 },
]

await test('code-mode drift uses real reads and disk output, even with opaque returns and verification', (t) => {
  const data = fixture(t, 4)
  data.writeOutput(data.expected)
  const code: ToolRow = {
    callId: 'code',
    tool: 'code_mode',
    input: { code: 'return await compareInventories()', timeout_ms: 30000 },
    status: 'completed',
    result: 'Published the A->B diff.',
  }
  const verify: ToolRow = {
    callId: 'verify',
    tool: 'read',
    input: { target: 'ws:lab', path: 'drift.json' },
    status: 'completed',
    result: numbered(JSON.stringify(data.expected)),
  }
  const setup = [openBench, openPeer]
  const rows = [...setup, code, verify]
  const passes = (history: readonly ToolRow[] = rows) =>
    gradeDrift(data.dir, data.work, data.workB, history, { path: 'code-mode' }).pass
  const echo: ToolRow = {
    ...code,
    result: JSON.stringify({
      answer: data.expected,
      reads: { a: data.a.length, b: data.b.length },
    }),
  }
  assert.equal(passes([...setup, echo]), false, 'a scripted-looking return cannot supply receipts')

  const observed = path.join(data.dir, 'observations')
  fs.mkdirSync(observed, { recursive: true })
  const write = { method: 'fs.writeFile', target: 'ws:lab', path: 'drift.json' }
  const inventory = { method: 'fs.readFile', path: 'inventory.jsonl' }
  const left = { ...inventory, target: 'ws:lab', bytes: Buffer.byteLength(data.a) }
  const right = { ...inventory, target: 'ws:mirror', bytes: Buffer.byteLength(data.b) }
  const receipts = (events: readonly object[]) =>
    fs.writeFileSync(
      path.join(observed, 'dispatch.jsonl'),
      events.map((row) => JSON.stringify({ entry: 'code-mode', ok: true, ...row })).join('\n'),
    )
  for (const events of [
    [left, write],
    [left, { ...right, bytes: right.bytes - 1 }, write],
    [left, { ...right, target: 'ws:other' }, write],
    [left, write, right],
    [left, right, write, write],
    [left, right, { method: 'shell', target: 'ws:lab' }, write],
  ]) {
    receipts(events)
    assert.equal(passes(), false)
  }
  receipts([left, right, write])
  assert.equal(passes(), true)
  assert.equal(passes([...setup, code]), true, 'verification is optional')
  assert.equal(
    passes([
      ...setup,
      { ...code, callId: 'prepare', input: { code: 'const lab = target("ws:lab")' }, result: '' },
      code,
      verify,
    ]),
    true,
  )

  const invalidRows: Record<string, ToolRow[]> = {
    'unbound code cell': [openBench, code, openPeer, verify],
    'mismatched workspace receipt': [
      { ...openBench, result: openBench.result.replace('target=ws:lab', 'target=ws:other') },
      openPeer,
      code,
      verify,
    ],
    'verification before code mode': [...setup, verify, code],
    'verification before final code cell': [...setup, { ...code, callId: 'first' }, verify, code],
    'verification with no code mode': [...setup, verify],
    'verification on peer': [
      ...setup,
      code,
      { ...verify, input: { target: 'ws:mirror', path: 'drift.json' } },
    ],
    'arbitrary read': [...rows, data.rows[2]],
    'failed verification': [...setup, code, { ...verify, status: 'error' }],
    'duplicate receipt': [...rows, verify],
    'direct write': [...rows, multiRows[2]],
    'shell route': [
      ...rows,
      {
        callId: 'shell',
        tool: 'shell',
        input: { target: 'ws:lab', command: 'true' },
        status: 'completed',
        result: '[exit 0]',
      },
    ],
  }
  for (const [reason, history] of Object.entries(invalidRows)) {
    assert.equal(passes(history), false, reason)
  }

  data.writeOutput({ ...data.expected, direction: 'B->A' })
  assert.equal(
    passes([...setup, echo, verify]),
    false,
    'echoed answer cannot replace the disk file',
  )
})

await test('multi-call check rejects wrong tools, duplicates, missing results and mixed agents', () => {
  assert.equal(driftMultiCallSatisfied(multiCalls, multiRows, multiEntries), true)
  assert.equal(
    driftMultiCallSatisfied(
      [multiCalls[0], { ...multiCalls[1], tool: 'write' }, multiCalls[2]],
      multiRows,
      multiEntries,
    ),
    false,
  )
  assert.equal(
    driftMultiCallSatisfied(
      [multiCalls[0], { ...multiCalls[1], callId: 'c0' }, multiCalls[2]],
      multiRows,
      multiEntries,
    ),
    false,
  )
  assert.equal(driftMultiCallSatisfied(multiCalls, multiRows.slice(0, 2), multiEntries), false)
  assert.equal(
    driftMultiCallSatisfied(
      [...multiCalls, { callId: 'x', tool: 'read', request: 5, delegated: true }],
      [...multiRows, { ...multiRows[0], callId: 'x' }],
      multiEntries,
    ),
    false,
  )
  assert.equal(
    driftMultiCallSatisfied(
      multiCalls,
      [multiRows[0], { ...multiRows[1], input: { target: 'ws:lab' } }, multiRows[2]],
      multiEntries,
    ),
    false,
  )
  assert.equal(driftMultiCallSatisfied(multiCalls, multiRows, [{ index: 3, toolCalls: 1 }]), false)
})
