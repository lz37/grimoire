import {
  BINARY_BYTES,
  expectedGrepCounts,
  expectedGrepMatches,
  expectedSearchFiles,
  programFilesFor,
} from './program-fixtures.ts'
import {
  arrayOf,
  errorOf,
  programComplete,
  programLimit,
  reasonOf,
  recordOf,
} from './program-verify-util.ts'

import type { Check } from '../mode/scenario.ts'

import type { ProgramEvidence } from './program-types.ts'

/** B3 checks: lossless bytes, search precision, guarded writes and sync counts. */
export function verifyFilesChecks(evidence: ProgramEvidence): Check[] {
  const checks: Check[] = []
  const b3 = evidence.b3

  const filesAlpha = programFilesFor('alpha')
  const expectedLosslessPaths = Object.keys(filesAlpha)
    .filter(
      (relative) =>
        relative.startsWith('lossless/') &&
        relative.endsWith('.txt') &&
        relative !== 'lossless/limit-only.txt',
    )
    .toSorted()
  const losslessByPath = new Map(b3.lossless.map((row) => [row.path, row]))
  const losslessMatch = expectedLosslessPaths.every((relative) => {
    const row = losslessByPath.get(relative)
    const expected = filesAlpha[relative]
    return (
      row !== undefined &&
      programComplete(row.read) &&
      row.read.program.value === expected &&
      row.disk === expected &&
      !
      row.read.isError
    )
  })
  const longRow = losslessByPath.get('lossless/long-folded.txt')
  const wideRow = losslessByPath.get('lossless/wide.txt')
  const longDisplay = recordOf(longRow?.read.value)
  const wideDisplay = recordOf(wideRow?.read.value)
  checks.push([
    losslessMatch &&
      b3.lossless.length === expectedLosslessPaths.length &&
      longDisplay?.['total_lines'] === 2100 &&
      longDisplay?.['truncated'] === true &&
      longDisplay?.['text'] !== longRow?.read.program?.value &&
      typeof wideDisplay?.['text'] === 'string' &&
      wideDisplay['text'] !== wideRow?.read.program?.value &&
      wideRow?.read.program?.value === filesAlpha['lossless/wide.txt'] &&
      
      filesAlpha['lossless/wide.txt']?.includes('↳') &&
      losslessByPath.get('lossless/empty.txt')?.read.program?.value === '' &&
      losslessByPath.get('lossless/crlf.txt')?.read.program?.value === 'first\r\nsecond\r\n' &&
      losslessByPath.get('lossless/no-newline.txt')?.read.program?.value === 'tail-中文-↳-done',
    `lossless file reads return complete exact UTF-8 bytes beside a bounded display page: ${JSON.stringify(
      {
        expectedPaths: expectedLosslessPaths,
        observedPaths: b3.lossless.map((row) => row.path),
        longTotal: longDisplay?.['total_lines'],
        longTruncated: longDisplay?.['truncated'],
        wideExact: wideRow?.read.program?.value === filesAlpha['lossless/wide.txt'],
      },
    )}`,
  ])
  checks.push([
    programLimit(b3.limitOnlyRead) &&
      typeof recordOf(b3.limitOnlyRead.value)?.['version'] === 'string' &&
      
      b3.limitOnlyWrite.isError &&
      errorOf(b3.limitOnlyWrite)?.['code'] === 'precondition_failed' &&
      (reasonOf(b3.limitOnlyWrite) === 'not_observed' ||
        reasonOf(b3.limitOnlyWrite) === 'stale_version') &&
      b3.diskAfterLimitOnlyWrite === filesAlpha['lossless/limit-only.txt'],
    `a limit program read still names the version but establishes no write observation: ${JSON.stringify(
      {
        limit: b3.limitOnlyRead.program,
        write: b3.limitOnlyWrite.value,
        disk: b3.diskAfterLimitOnlyWrite,
      },
    )}`,
  ])

  const sameName = b3.sameName
  const expectedGlob = expectedSearchFiles(filesAlpha)
  const expectedMatches = expectedGrepMatches(filesAlpha, 'needle').map(
    ({ before, after, ...hit }) => ({
      ...hit,
      ...(before === undefined ? {} : { before: [before] }),
      ...(after === undefined ? {} : { after: [after] }),
    }),
  )
  const expectedCounts = expectedGrepCounts(filesAlpha, 'needle')
  const listValue = recordOf(b3.list.program?.value)
  const globValue = recordOf(b3.glob.program?.value)
  const grepContentValue = recordOf(b3.grepContent.program?.value)
  const grepCountValue = recordOf(b3.grepCount.program?.value)
  const grepEmptyValue = recordOf(b3.grepEmpty.program?.value)
  const grepPartialValue = recordOf(b3.grepPartial.program?.value)
  const listEntries = arrayOf(listValue?.['entries']).map((entry) => {
    const row = recordOf(entry)
    return { name: row?.['name'], kind: row?.['kind'], size: row?.['size'] }
  })
  const programMatches = arrayOf(grepContentValue?.['matches']).map((entry) => {
    const row = recordOf(entry)
    return {
      path: row?.['path'],
      line: row?.['line'],
      column: row?.['column'],
      text: row?.['text'],
      ...(row?.['before'] === undefined ? {} : { before: row['before'] }),
      ...(row?.['after'] === undefined ? {} : { after: row['after'] }),
    }
  })
  checks.push([
    programComplete(sameName.alphaA) &&
      sameName.alphaA.program.value === filesAlpha['alias-a/same.mjs'] &&
      sameName.alphaB.program?.value === filesAlpha['alias-b/same.mjs'] &&
      sameName.betaA.program?.value === programFilesFor('beta')['alias-a/same.mjs'] &&
      sameName.alphaA.program.value !== sameName.alphaB.program?.value &&
      sameName.alphaA.program.value !== sameName.betaA.program?.value &&
      sameName.diskAlphaA === filesAlpha['alias-a/same.mjs'] &&
      sameName.diskAlphaB === filesAlpha['alias-b/same.mjs'] &&
      sameName.diskBetaA === programFilesFor('beta')['alias-a/same.mjs'] &&
      b3.list.program?.status === 'complete' &&
      listValue?.['path'] === 'alias-a' &&
      listValue?.['total'] === 1 &&
      listEntries.length === 1 &&
      listEntries[0]?.name === 'same.mjs' &&
      listEntries[0]?.kind === 'file' &&
      typeof listEntries[0]?.size === 'number',
    `same-named files stay distinct per target and directory reads return structured unpaged entries: ${JSON.stringify(
      {
        alpha: sameName.alphaA.program?.value,
        beta: sameName.betaA.program?.value,
        list: listEntries,
      },
    )}`,
  ])
  checks.push([
    b3.glob.program?.status === 'complete' &&
      globValue?.['path'] === 'search' &&
      globValue?.['total'] === expectedGlob.length &&
      JSON.stringify(arrayOf(globValue?.['matches']).map((entry) => recordOf(entry)?.['path'])) ===
        JSON.stringify(expectedGlob) &&
      b3.grepContent.program?.status === 'complete' &&
      grepContentValue?.['path'] === 'search' &&
      grepContentValue?.['total'] === expectedMatches.length &&
      JSON.stringify(programMatches) === JSON.stringify(expectedMatches) &&
      b3.grepCount.program?.status === 'complete' &&
      grepCountValue?.['path'] === 'search' &&
      grepCountValue?.['total'] === expectedCounts.length &&
      arrayOf(grepCountValue?.['counts']).length === expectedCounts.length &&
      expectedCounts.every(({ path, count }, index) => {
        const row = recordOf(arrayOf(grepCountValue?.['counts'])[index])
        return row?.['path'] === path && row['count'] === count
      }) &&
      b3.grepEmpty.program?.status === 'complete' &&
      grepEmptyValue?.['total'] === 0 &&
      JSON.stringify(grepEmptyValue?.['matches']) === '[]' &&
      b3.grepPartial.program?.status === 'complete' &&
      grepPartialValue?.['path'] === 'search/one.txt' &&
      arrayOf(grepPartialValue?.['matches']).length === 2 &&
      programLimit(b3.grepLimit),
    `glob/grep program data returns complete sorted matches with exact line/column/context, empty and partial hits, and a visible limit: ${JSON.stringify(
      {
        glob: globValue,
        grep: { total: grepContentValue?.['total'], matches: programMatches },
        count: grepCountValue,
        empty: grepEmptyValue,
        partial: grepPartialValue,
        limit: b3.grepLimit.program,
      },
    )}`,
  ])

  const guarded = b3.guarded
  const updatedContent = 'one\r\n三↳\nno-tail'
  checks.push([
    !
    guarded.create.isError &&
      guarded.create.program === undefined &&
      guarded.diskCreate === 'one\r\n二↳\nno-tail' &&
      typeof recordOf(guarded.create.value)?.['version'] === 'string' &&
      
      guarded.createExisting.isError &&
      errorOf(guarded.createExisting)?.['code'] === 'precondition_failed' &&
      reasonOf(guarded.createExisting) === 'already_exists' &&
      guarded.diskAfterExisting === 'seed\n' &&
      programComplete(guarded.readCreated) &&
      !
      guarded.edit.isError &&
      guarded.edit.program === undefined &&
      recordOf(guarded.edit.value)?.['replacements'] === 1 &&
      guarded.diskEdit === updatedContent &&
      
      guarded.staleEdit.isError &&
      errorOf(guarded.staleEdit)?.['code'] === 'precondition_failed' &&
      reasonOf(guarded.staleEdit) === 'stale_version' &&
      guarded.diskAfterStaleEdit === updatedContent &&
      programComplete(guarded.rereadCreated) &&
      
      guarded.staleAfterReread.isError &&
      errorOf(guarded.staleAfterReread)?.['code'] === 'precondition_failed' &&
      reasonOf(guarded.staleAfterReread) === 'stale_version' &&
      guarded.diskAfterStaleReread === updatedContent,
    `guarded program create/edit match exact bytes and refuse stale versions even after a newer observation: ${JSON.stringify(
      {
        createDisk: guarded.diskCreate,
        editDisk: guarded.diskEdit,
        stale: [reasonOf(guarded.staleEdit), reasonOf(guarded.staleAfterReread)],
      },
    )}`,
  ])
  checks.push([
    
    guarded.omittedVersion.isError &&
      guarded.diskAfterOmitted === 'seed\n' &&
      
      guarded.crossAgent.isError &&
      errorOf(guarded.crossAgent)?.['code'] === 'precondition_failed' &&
      (reasonOf(guarded.crossAgent) === 'not_observed' ||
        reasonOf(guarded.crossAgent) === 'stale_version') &&
      guarded.diskAfterCrossAgent === 'seed\n' &&
      programComplete(guarded.ownReadAfterCross) &&
      !
      guarded.ownWriteAfterCross.isError &&
      guarded.diskAfterOwnWrite === 'cross-agent\n' &&
      
      guarded.crossTarget.isError &&
      errorOf(guarded.crossTarget)?.['code'] === 'precondition_failed' &&
      guarded.diskBetaBefore === programFilesFor('beta')['alias-a/same.mjs'] &&
      guarded.diskBetaAfter === guarded.diskBetaBefore,
    `program writes require the calling agent's own read, refuse omitted versions and never borrow a version across targets: ${JSON.stringify(
      {
        omitted: guarded.omittedVersion.value,
        crossAgent: guarded.crossAgent.value,
        crossTarget: guarded.crossTarget.value,
        beta: [guarded.diskBetaBefore, guarded.diskBetaAfter],
      },
    )}`,
  ])
  checks.push([
    !
    guarded.deleteWithoutVersion.isError &&
      !
      guarded.diskAfterDeleteExists &&
      
      guarded.writeAfterDelete.isError &&
      errorOf(guarded.writeAfterDelete)?.['code'] === 'precondition_failed' &&
      !
      guarded.diskAfterDeleteWriteExists &&
      
      guarded.readFailure.isError &&
      errorOf(guarded.readFailure)?.['code'] === 'path_invalid' &&
      
      guarded.corruptNullWrite.isError &&
      errorOf(guarded.corruptNullWrite)?.['code'] === 'precondition_failed' &&
      reasonOf(guarded.corruptNullWrite) === 'already_exists' &&
      
      guarded.corruptVersionWrite.isError &&
      errorOf(guarded.corruptVersionWrite)?.['code'] === 'precondition_failed' &&
      guarded.diskBinaryAfter === BINARY_BYTES.toString('base64') &&
      
      guarded.outOfBoundsRead.isError &&
      (errorOf(guarded.outOfBoundsRead)?.['code'] === 'path_invalid' ||
        errorOf(guarded.outOfBoundsRead)?.['code'] === 'target_denied') &&
      
      guarded.outOfBoundsWrite.isError &&
      !
      guarded.escapeExists &&
      
      guarded.searchProofWrite.isError &&
      errorOf(guarded.searchProofWrite)?.['code'] === 'precondition_failed' &&
      reasonOf(guarded.searchProofWrite) === 'already_exists' &&
      guarded.diskAfterSearchProof === 'proof-needle\n',
    `delete has no version protection, failed reads/out-of-bounds paths establish no write proof, and binary bytes stay untouched: ${JSON.stringify(
      {
        deleteExists: guarded.diskAfterDeleteExists,
        afterDeleteWriteExists: guarded.diskAfterDeleteWriteExists,
        readFailure: guarded.readFailure.value,
        corrupt: [guarded.corruptNullWrite.value, guarded.corruptVersionWrite.value],
        binary: guarded.diskBinaryAfter,
        escapeExists: guarded.escapeExists,
      },
    )}`,
  ])

  const receipts = arrayOf(b3.syncs.writeReceipts)
  checks.push([
    b3.syncs.readsBefore === b3.syncs.readsAfter &&
      b3.syncs.writeAfter > b3.syncs.readsAfter &&
      b3.syncs.writeDelta === 2 &&
      receipts.length === 2 &&
      ['broken', 'semantic'].every((server) =>
        receipts.some((entry) => {
          const row = recordOf(entry)
          return row?.['server'] === server && row['version'] === 1
        }),
      ),
    `file/search program reads do not sync LSP documents while a guarded .mjs write queues matching servers: ${JSON.stringify(
      {
        before: b3.syncs.readsBefore,
        after: b3.syncs.readsAfter,
        writeAfter: b3.syncs.writeAfter,
        delta: b3.syncs.writeDelta,
        receipts,
      },
    )}`,
  ])
  return checks
}
