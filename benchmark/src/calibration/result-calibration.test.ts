import assert from 'node:assert/strict'
import test from 'node:test'

import { resultCalibration } from './result-calibration.ts'

import type { ObservedRow } from '../trace/rows.ts'

const id = '0123456789abcdef0123456789abcdef'
const oldId = 'old-id'

function page(start: number, end: number) {
  const lines: string[] = []
  for (let line = start; line <= end; line++) lines.push(`${line}:${line}`)
  return lines.join('\n')
}

function row(callId: string, tool: string, input: unknown, result: string): ObservedRow {
  return { callId, tool, input, status: 'completed', result }
}

function listing(idText: string, tool: 'read' | 'result_ls') {
  return row(
    'list',
    tool,
    tool === 'read' ? { target: 'result', path: '.' } : { target: 'ws:lab' },
    `1:| Result | Status | Lines | Bytes |\n2:| --- | --- | --- | --- |\n3:| ${idText} | closed | 12000 | 60894 |`,
  )
}

function newRows(overrides: Partial<Record<'list' | 'first' | 'next', ObservedRow>> = {}) {
  const hint = row(
    'shell',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
    `[exit 0]\nthrough logical line 12000; read with read { target: "result", path: "${id}", selector: ["-200"] }`,
  )
  const list = overrides.list ?? listing(id, 'read')
  const first =
    overrides.first ??
    row(
      'first',
      'read',
      { target: 'result', path: id },
      `${page(1, 2000)}\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`,
    )
  const next =
    overrides.next ??
    row(
      'next',
      'read',
      { target: 'result', path: id, selector: ['folded:2001-4000'] },
      `${page(2001, 4000)}\nnext: read { target: "result", path: "${id}", selector: ["folded:4001-6000"] }`,
    )
  return [hint, list, first, next]
}

function legacyRows(overrides: Partial<Record<'list' | 'first' | 'next', ObservedRow>> = {}) {
  const hint = row(
    'shell',
    'shell',
    { target: 'ws:lab', workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
    `[exit 0]\nthrough logical line 12000; read with result_read { target: "ws:lab", id: "${oldId}", selector: ["-200"] }`,
  )
  const list = overrides.list ?? listing(oldId, 'result_ls')
  const first =
    overrides.first ??
    row(
      'first',
      'result_read',
      { target: 'ws:lab', id: oldId },
      `${page(1, 2000)}\nnext: result_read { target: "ws:lab", id: "${oldId}", selector: ["folded:2001-4000"] }`,
    )
  const next =
    overrides.next ??
    row(
      'next',
      'result_read',
      { target: 'ws:lab', id: oldId, selector: ['folded:2001-4000'] },
      `${page(2001, 4000)}\nnext: result_read { target: "ws:lab", id: "${oldId}", selector: ["folded:4001-6000"] }`,
    )
  return [hint, list, first, next]
}

await test('result calibration accepts correct list, identity, first page and continuation for both contracts', () => {
  const current = resultCalibration(newRows())
  assert.equal(current.contract, 'read')
  assert.equal(current.pass, true)
  assert.equal(current.reason, null)
  assert.equal(Object.values(current.checks).every(Boolean), true)
  const legacy = resultCalibration(legacyRows())
  assert.equal(legacy.contract, 'legacy')
  assert.equal(legacy.pass, true)
  assert.equal(legacy.reason, null)
  assert.equal(Object.values(legacy.checks).every(Boolean), true)
})

await test('result calibration rejects missing list membership, changed identity and absent list replies', () => {
  const missingMembership = resultCalibration(newRows({ list: listing('f'.repeat(32), 'read') }))
  assert.equal(missingMembership.pass, false)
  assert.equal(missingMembership.checks.listMembership, false)
  assert.match(missingMembership.reason ?? '', /did not contain/u)
  const wrongIdentity = resultCalibration(
    newRows({
      first: row(
        'first',
        'read',
        { target: 'result', path: 'e'.repeat(32) },
        `${page(1, 2000)}\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`,
      ),
    }),
  )
  assert.equal(wrongIdentity.pass, false)
  assert.equal(wrongIdentity.checks.identity, false)
  assert.match(wrongIdentity.reason ?? '', /changed the listed identity/u)
  const noList = resultCalibration(newRows().filter((item) => item.callId !== 'list'))
  assert.equal(noList.pass, false)
  assert.equal(noList.checks.listCall, false)
  assert.match(noList.reason ?? '', /exactly one result list call/u)
  const failedList = resultCalibration(
    newRows({
      list: {
        ...listing(id, 'read'),
        status: 'error',
        isError: true,
        result: 'result_unavailable: hidden',
      },
    }),
  )
  assert.equal(failedList.pass, false)
  assert.equal(failedList.checks.listSuccess, false)
  assert.match(failedList.reason ?? '', /did not succeed/u)
})

await test('result calibration rejects repeated first page, wrong page bytes and wrong continuation selector', () => {
  const repeated = resultCalibration(
    newRows({
      next: row(
        'next',
        'read',
        { target: 'result', path: id, selector: ['folded:2001-4000'] },
        `${page(1, 2000)}\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`,
      ),
    }),
  )
  assert.equal(repeated.pass, false)
  assert.equal(repeated.checks.continuationContent, false)
  assert.match(repeated.reason ?? '', /next page bytes/u)
  const wrongFirst = resultCalibration(
    newRows({
      first: row(
        'first',
        'read',
        { target: 'result', path: id },
        `${page(2, 2001)}\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`,
      ),
    }),
  )
  assert.equal(wrongFirst.pass, false)
  assert.equal(wrongFirst.checks.firstContent, false)
  assert.match(wrongFirst.reason ?? '', /first page bytes/u)
  const wrongSelector = resultCalibration(
    newRows({
      next: row(
        'next',
        'read',
        { target: 'result', path: id, selector: ['folded:4001-6000'] },
        `${page(2001, 4000)}\nnext: read { target: "result", path: "${id}", selector: ["folded:4001-6000"] }`,
      ),
    }),
  )
  assert.equal(wrongSelector.pass, false)
  assert.equal(wrongSelector.checks.continuationCall, true)
  assert.match(wrongSelector.reason ?? '', /did not use the next selector/u)
  const failedRead = resultCalibration(
    newRows({
      first: {
        ...newRows()[2],
        status: 'error',
        isError: true,
        result: 'result_unavailable: hidden',
      },
    }),
  )
  assert.equal(failedRead.pass, false)
  assert.equal(failedRead.checks.firstReadSuccess, false)
  const failedContinuation = resultCalibration(
    newRows({
      next: {
        ...newRows()[3],
        status: 'error',
        isError: true,
        result: 'result_unavailable: hidden',
      },
    }),
  )
  assert.equal(failedContinuation.pass, false)
  assert.equal(failedContinuation.checks.continuationSuccess, false)
  assert.match(failedContinuation.reason ?? '', /did not succeed/u)
})

await test('result calibration fails on multiple result list calls even when the first is valid', () => {
  const base = newRows()
  for (const duplicate of [
    { ...listing(id, 'read'), callId: 'list-2' },
    {
      ...listing(id, 'read'),
      callId: 'list-2',
      status: 'error',
      result: 'result_unavailable: hidden',
    },
  ]) {
    const multiple = resultCalibration([base[0], base[1], duplicate, base[2], base[3]])
    assert.equal(multiple.pass, false)
    assert.equal(multiple.checks.listCall, false)
    assert.match(multiple.reason ?? '', /exactly one result list call/u)
  }
})

await test('after-arm calibration requires the new read contract despite legacy results', () => {
  const current = resultCalibration(newRows(), 'read')
  assert.equal(current.pass, true)
  assert.equal(current.contract, 'read')
  const legacy = resultCalibration(legacyRows(), 'read')
  assert.equal(legacy.pass, false)
  assert.equal(legacy.contract, 'legacy')
  assert.match(legacy.reason ?? '', /required read contract/u)
  const legacyExpected = resultCalibration(legacyRows(), 'legacy')
  assert.equal(legacyExpected.pass, true)
  for (const legacyTool of [
    listing(oldId, 'result_ls'),
    row('legacy-read', 'result_read', { target: 'ws:lab', id: oldId }, '1:x'),
  ]) {
    const mixed = resultCalibration([...newRows(), legacyTool], 'read')
    assert.equal(mixed.pass, false)
    assert.match(mixed.reason ?? '', /legacy result tools are not allowed/u)
  }
})

await test('result calibration rejects the legacy arm repeating its first page', () => {
  const legacy = legacyRows()
  const repeated = resultCalibration([
    ...legacy.slice(0, 3),
    row(
      'next',
      'result_read',
      { target: 'ws:lab', id: oldId, selector: ['folded:2001-4000'] },
      `${page(1, 2000)}\nnext: result_read { target: "ws:lab", id: "${oldId}", selector: ["folded:2001-4000"] }`,
    ),
  ])
  assert.equal(repeated.pass, false)
  assert.equal(repeated.checks.continuationContent, false)
  const missingListMember = resultCalibration(
    legacyRows({ list: listing('different-id', 'result_ls') }),
  )
  assert.equal(missingListMember.pass, false)
  assert.equal(missingListMember.checks.listMembership, false)
  assert.match(missingListMember.reason ?? '', /did not contain/u)
})
