import assert from 'node:assert/strict'
import test from 'node:test'

import { object } from '../harness/arguments.ts'

import { SOURCE_FILES } from './fixtures.ts'
import {
  BUDGET_FRESH,
  DRIFT_DECOYS,
  DRIFT_EXPECTED,
  DRIFT_FILES,
  expectedGrepCounts,
  expectedGrepMatches,
  expectedSearchFiles,
  programFilesFor,
  expectedDocumentSymbols,
  BINARY_BYTES,
} from './program-fixtures.ts'
import { observed } from './program-types.ts'
import { displayOwnerValue } from './program-verify-util.ts'
import { verifySemanticPrograms } from './program-verify.ts'

import type { ProgramEvidence } from './program-types.ts'

function failedDetails(evidence: ProgramEvidence | undefined): string[] {
  return verifySemanticPrograms(evidence)
    .filter(([ok]) => !ok)
    .map(([, detail]) => detail)
}

await test('program verification rejects absent evidence', () => {
  assert.deepEqual(verifySemanticPrograms(undefined), [
    [false, 'program exercise produced no evidence'],
  ])
})

function emptyEvidence(): ProgramEvidence {
  const obs = { isError: false, value: null }
  const snapshot = {
    closed: false,
    aborted: false,
    timedOut: false,
    calls: 0,
    completed: 0,
    running: 0,
    queued: 0,
    queuedPeak: 0,
    queuedTotal: 0,
    rejected: 0,
    cancelled: 0,
    cancelledQueued: 0,
    cancelledDispatched: 0,
    bytes: 0,
    reservedBytes: 0,
    maxCalls: 0,
    maxBytes: 0,
    agents: {},
    nodes: {},
    services: {},
  }
  return {
    budget: 0,
    budgetRun: {
      shared: snapshot,
      maxCalls: { first: obs, second: obs, third: obs, snapshot },
      bytes: {
        first: obs,
        second: obs,
        write: obs,
        ordinaryWrite: obs,
        diskAfterWrite: null,
        snapshot,
      },
    },
    bindings: { entries: [], nodeIds: {} },
    drift: {
      leftRead: obs,
      rightRead: obs,
      initialWrite: obs,
      diskInitial: null,
      outRead: obs,
      mutatedRight: obs,
      mutatedRightWrite: obs,
      secondLeftRead: obs,
      secondRightRead: obs,
      editedWrite: obs,
      diskEdited: null,
      staleWrite: obs,
      diskAfterStale: null,
      emptyLeftRead: obs,
      emptyRightRead: obs,
      emptyWrite: obs,
      diskEmpty: null,
      diskAlphaRightDecoy: null,
      diskBetaLeftDecoy: null,
      diskAlphaEmptyDecoy: null,
      diskBetaEmptyDecoy: null,
    },
    impact: {
      diagnostics: obs,
      references: obs,
      referencesDelta: 0,
      symbols: obs,
      symbolsDelta: 0,
      workspaceSymbols: obs,
      workspaceSymbolsDelta: 0,
      limitReferences: obs,
      slowDiagnostics: obs,
      outcomes: [],
      submissionIds: [],
      completionIds: [],
      batchId: '',
      ownerLoopDelta: 0,
      betaOwner: obs,
      betaRead: obs,
      businessError: obs,
      large: obs,
      limitMcp: obs,
      normalMcp: obs,
      invisibleDenied: obs,
      invisibleMcpBefore: 0,
      invisibleMcpAfter: 0,
      revokedRead: obs,
      revokedMcp: obs,
      betaMcpBeforeRevoke: 0,
      betaMcpAfterRevoke: 0,
    },
    b2: {
      shell: {
        success: obs,
        nonzero: obs,
        sideEffect: obs,
        sideEffectDisk: null,
        limit: obs,
        background: obs,
        nonUtf8: obs,
      },
      mcp: {
        owner: obs,
        businessError: obs,
        large: obs,
        largeTraceCalls: 0,
        limit: obs,
        normal: obs,
        normalProgram: false,
      },
    },
    b3: {
      lossless: [],
      limitOnlyRead: obs,
      limitOnlyWrite: obs,
      diskAfterLimitOnlyWrite: null,
      sameName: {
        alphaA: obs,
        alphaB: obs,
        betaA: obs,
        diskAlphaA: null,
        diskAlphaB: null,
        diskBetaA: null,
      },
      list: obs,
      glob: obs,
      grepContent: obs,
      grepCount: obs,
      grepEmpty: obs,
      grepPartial: obs,
      grepLimit: obs,
      guarded: {
        create: obs,
        diskCreate: null,
        createExisting: obs,
        diskAfterExisting: null,
        readCreated: obs,
        edit: obs,
        diskEdit: null,
        staleEdit: obs,
        diskAfterStaleEdit: null,
        rereadCreated: obs,
        staleAfterReread: obs,
        diskAfterStaleReread: null,
        omittedVersion: obs,
        diskAfterOmitted: null,
        crossAgent: obs,
        diskAfterCrossAgent: null,
        ownReadAfterCross: obs,
        ownWriteAfterCross: obs,
        diskAfterOwnWrite: null,
        crossTarget: obs,
        diskBetaBefore: null,
        diskBetaAfter: null,
        deleteWithoutVersion: obs,
        diskAfterDeleteExists: false,
        writeAfterDelete: obs,
        diskAfterDeleteWriteExists: false,
        readFailure: obs,
        corruptNullWrite: obs,
        corruptVersionWrite: obs,
        diskBinaryAfter: '',
        outOfBoundsRead: obs,
        outOfBoundsWrite: obs,
        escapeExists: false,
        searchProofWrite: obs,
        diskAfterSearchProof: null,
      },
      syncs: {
        readsBefore: 0,
        readsAfter: 0,
        writeAfter: 0,
        writeReceipts: [],
        writeDelta: 0,
      },
    },
    traces: { alphaLsp: [], alphaMcp: [], betaMcp: [], slowLsp: [], invisibleMcp: [] },
  }
}

await test('program verification reports each missing group when evidence is incomplete', () => {
  const details = failedDetails(emptyEvidence())
  assert.ok(details.length >= 10)
  assert.ok(details.some((detail) => detail.includes('drift reads both permitted workspaces')))
  assert.ok(details.some((detail) => detail.includes('LSP references program data is partial')))
  assert.ok(details.some((detail) => detail.includes('lossless file reads return complete')))
  assert.ok(details.some((detail) => detail.includes('guarded program create/edit')))
  assert.ok(details.some((detail) => detail.includes('unpermitted and revoked targets')))
  assert.ok(details.some((detail) => detail.includes('shared ProgramBudget records nonzero')))
  assert.ok(
    details.some((detail) => detail.includes('requestOptions.binding through the real Sigil hub')),
  )
  assert.equal(
    details.some((detail) => detail.includes('TypeError')),
    false,
  )
})

await test('drift truth changes when one side changes and empty diff is explicit', () => {
  const initial = DRIFT_EXPECTED.initial
  const changed = DRIFT_EXPECTED.changed
  const empty = DRIFT_EXPECTED.empty
  assert.notEqual(initial, changed)
  assert.equal(empty, '{"onlyLeft":[],"onlyRight":[],"changed":[]}\n')
  assert.deepEqual(JSON.parse(empty), { onlyLeft: [], onlyRight: [], changed: [] })
  const first: unknown = JSON.parse(initial)
  assert(object(first))
  assert.deepEqual(first['onlyLeft'], ['mid'])
  assert.deepEqual(first['onlyRight'], ['beta'])
  const changedRows = first['changed']
  assert(Array.isArray(changedRows))
  assert.deepEqual(
    changedRows.map((row: unknown) => {
      assert(object(row))
      return row['name']
    }),
    ['alpha'],
  )
})

await test('drift provenance seeds distinct opposite-side decoys and fresh budget paths stay untouched', () => {
  const alpha = programFilesFor('alpha')
  const beta = programFilesFor('beta')
  assert.equal(alpha['drift/left.jsonl'], DRIFT_FILES.left)
  assert.equal(alpha['drift/right.jsonl'], DRIFT_DECOYS.rightOnAlpha)
  assert.equal(beta['drift/left.jsonl'], DRIFT_DECOYS.leftOnBeta)
  assert.equal(beta['drift/right.jsonl'], DRIFT_FILES.right)
  assert.equal(alpha['drift/empty-a.jsonl'], DRIFT_FILES.empty)
  assert.equal(alpha['drift/empty-b.jsonl'], DRIFT_DECOYS.emptyOnAlpha)
  assert.equal(beta['drift/empty-b.jsonl'], DRIFT_FILES.empty)
  assert.notEqual(alpha['drift/right.jsonl'], beta['drift/right.jsonl'])
  assert.equal(typeof alpha[BUDGET_FRESH.maxCalls], 'string')
  assert.equal(typeof alpha[BUDGET_FRESH.bytes], 'string')
})

await test('grep and search truth includes columns, context, empty and partial cases', () => {
  const files = programFilesFor('alpha')
  const rows = expectedGrepMatches(files, 'needle')
  assert.deepEqual(
    rows.map((row) => [row.path, row.line, row.column, row.text]),
    [
      ['search/one.txt', 1, 7, 'alpha needle one'],
      ['search/one.txt', 4, 8, 'second needle line'],
      ['search/two.txt', 1, 3, '中文needle测试'],
    ],
  )
  assert.equal(rows[0]?.before, undefined)
  assert.equal(rows[0]?.after, 'before-line')
  assert.equal(rows[1]?.before, 'after-line')
  assert.equal(rows[1]?.after, 'end line')
  assert.deepEqual(expectedGrepCounts(files, 'needle'), [
    { path: 'search/one.txt', count: 2 },
    { path: 'search/two.txt', count: 1 },
  ])
  assert.deepEqual(expectedSearchFiles(files), [
    'search/one.txt',
    'search/two.txt',
    'search/zero.txt',
  ])
  assert.deepEqual(expectedGrepMatches(files, 'NO_SUCH_TOKEN_XYZ'), [])
})

await test('lossless fixtures preserve folded length, wide multibyte, CRLF and no trailing newline', () => {
  const files = programFilesFor('alpha')
  assert.equal(files['lossless/long-folded.txt']?.split('\n').filter(Boolean).length, 2100)
  assert.equal((files['lossless/wide.txt'] ?? '').length > 240, true)
  assert.equal(files['lossless/wide.txt']?.includes('中文↳'), true)
  assert.equal(files['lossless/crlf.txt'], 'first\r\nsecond\r\n')
  assert.equal(files['lossless/no-newline.txt'], 'tail-中文-↳-done')
  assert.equal(files['lossless/empty.txt'], '')
  assert.notEqual(programFilesFor('beta')['alias-a/same.mjs'], files['alias-a/same.mjs'])
  assert.deepEqual(
    expectedDocumentSymbols(SOURCE_FILES['src/registry.mjs'] ?? '', 'src/registry.mjs'),
    [
      { name: 'OWNER_KEY', kind: 14, path: 'src/registry.mjs', line: 1, column: 14 },
      { name: 'readOwner', kind: 12, path: 'src/registry.mjs', line: 3, column: 17 },
    ],
  )
  assert.equal(BINARY_BYTES.includes(0), true)
})

await test('observed preserves program status and value without confusing display errors', () => {
  const complete = observed({
    value: { path: 'a', version: 'v1' },
    program: { status: 'complete', value: 'raw' },
  })
  assert.equal(complete.program?.status, 'complete')
  assert.equal(complete.program?.value, 'raw')
  const limited = observed({
    value: { path: 'a' },
    program: { status: 'limit', reason: 'program_bytes' },
  })
  assert.equal(limited.program?.status, 'limit')
  assert.equal(Object.hasOwn(limited.program ?? {}, 'value'), false)
  const denied = observed({ value: { code: 'target_denied' }, isError: true })
  assert.equal('program' in denied, false)
  const normal = observed({
    value: {
      structuredContent: { owner: 'display-owner' },
      content: [{ type: 'text', text: '{"owner":"display-owner"}' }],
    },
  })
  assert.equal(displayOwnerValue(normal), 'display-owner')
})
