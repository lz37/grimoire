import { OWNERS_ALPHA, OWNERS_BETA, SOURCE_FILES, expectedReferences } from './fixtures.ts'
import {
  DRIFT_DECOYS,
  DRIFT_EXPECTED,
  DRIFT_FILES,
  IMPACT_BATCH_ID,
  expectedDocumentSymbols,
} from './program-fixtures.ts'
import { verifyFilesChecks } from './program-verify-files.ts'
import { verifyRuntimeChecks } from './program-verify-runtime.ts'
import {
  arrayOf,
  errorOf,
  locationsFromProgram,
  displayOwnerValue,
  ownerRequestId,
  ownerValue,
  programComplete,
  programLimit,
  reasonOf,
  recordOf,
  symbolsFromProgram,
} from './program-verify-util.ts'

import type { Check } from '../mode/scenario.ts'

import type { ProgramEvidence } from './program-types.ts'

/**
 * Judge the trusted program-data evidence independently from seeded fixtures.
 * Each group reports its own failure detail so missing completeness, truncation,
 * denied targets and raw disk bytes stay distinguishable.
 */
export function verifySemanticPrograms(evidence: ProgramEvidence | undefined): Check[] {
  if (evidence === undefined) return [[false, 'program exercise produced no evidence']]
  const checks: Check[] = []
  const expectedRefs = expectedReferences()
  const expectedRefKeys = expectedRefs.map((row) => `${row.path}:${row.line}:${row.column}`)
  const expectedRefContent = new Map(
    expectedRefs.map((row) => [`${row.path}:${row.line}:${row.column}`, row.content]),
  )

  // C2 drift: exact diff, mutation changes answer, empty diff, stale write guard.
  const initialExpected = DRIFT_EXPECTED.initial
  const changedExpected = DRIFT_EXPECTED.changed
  const emptyExpected = DRIFT_EXPECTED.empty
  const drift = evidence.drift
  checks.push([
    programComplete(drift.leftRead) &&
      drift.leftRead.program.value === DRIFT_FILES.left &&
      drift.leftRead.program.value !== DRIFT_DECOYS.leftOnBeta &&
      programComplete(drift.rightRead) &&
      drift.rightRead.program.value === DRIFT_FILES.right &&
      drift.rightRead.program.value !== DRIFT_DECOYS.rightOnAlpha &&
      programComplete(drift.secondLeftRead) &&
      drift.secondLeftRead.program.value === DRIFT_FILES.left &&
      programComplete(drift.secondRightRead) &&
      drift.secondRightRead.program.value === DRIFT_FILES.rightChanged &&
      drift.diskInitial !== drift.diskEdited &&
      !
      drift.mutatedRightWrite.isError &&
      !
      drift.initialWrite.isError &&
      drift.initialWrite.program === undefined &&
      drift.diskInitial === initialExpected &&
      drift.diskAlphaRightDecoy === DRIFT_DECOYS.rightOnAlpha &&
      drift.diskBetaLeftDecoy === DRIFT_DECOYS.leftOnBeta,
    `drift reads both permitted workspaces' complete inputs and writes the exact independent diff: initial=${JSON.stringify(drift.diskInitial)} expected=${JSON.stringify(initialExpected)}`,
  ])
  checks.push([
    !
    drift.editedWrite.isError &&
      drift.editedWrite.program === undefined &&
      drift.diskEdited === changedExpected &&
      
      drift.staleWrite.isError &&
      errorOf(drift.staleWrite)?.['code'] === 'precondition_failed' &&
      reasonOf(drift.staleWrite) === 'stale_version' &&
      drift.diskAfterStale === changedExpected &&
      programComplete(drift.emptyLeftRead) &&
      programComplete(drift.emptyRightRead) &&
      !
      drift.emptyWrite.isError &&
      drift.diskEmpty === emptyExpected &&
      drift.diskEmpty !== null &&
      drift.diskEmpty.includes('"onlyLeft":[]') &&
      drift.diskEmpty.includes('"changed":[]') &&
      drift.diskAlphaEmptyDecoy === DRIFT_DECOYS.emptyOnAlpha &&
      drift.diskBetaEmptyDecoy === DRIFT_DECOYS.emptyOnBeta,
    `changing one side changes the written diff, stale writes are refused, and empty diff is judgeable: edited=${JSON.stringify(drift.diskEdited)} staleReason=${String(reasonOf(drift.staleWrite))} empty=${JSON.stringify(drift.diskEmpty)}`,
  ])

  // C2 impact: LSP partial aggregation, dedupe, reverse order, MCP owner per target.
  const references = locationsFromProgram(evidence.impact.references)
  const semanticLocations = references.servers.find((row) => row['server'] === 'semantic')
  const brokenLocations = references.servers.find((row) => row['server'] === 'broken')
  const expectedSemanticRows = expectedRefs.map((row) => `${row.path}:${row.line}:${row.column}`)
  const semanticKeys = arrayOf(semanticLocations?.['locations']).map((row) => {
    const hit = recordOf(row)
    return `${String(hit?.['path'])}:${String(hit?.['line'])}:${String(hit?.['column'])}`
  })
  const uniqueKeys = [...new Set(semanticKeys)].toSorted()
  checks.push([
    evidence.impact.diagnostics.program?.status === 'complete' &&
      typeof recordOf(evidence.impact.diagnostics.program?.value)?.['version'] === 'number' &&
      recordOf(evidence.impact.diagnostics.program?.value)?.['servers'] !== undefined &&
      evidence.impact.references.program?.status === 'partial' &&
      evidence.impact.references.program?.reason === 'server_error' &&
      references.servers.length === 2 &&
      semanticLocations !== undefined &&
      brokenLocations !== undefined &&
      semanticKeys.length === expectedSemanticRows.length + 1 &&
      JSON.stringify(uniqueKeys) === JSON.stringify(expectedSemanticRows.toSorted()) &&
      arrayOf(brokenLocations?.['locations']).length === 0 &&
      recordOf(brokenLocations?.['error'])?.['code'] === 'upstream_error' &&
      evidence.impact.referencesDelta === 2,
    `LSP references program data is partial across a failed server, keeps duplicates, ignores the page selector and makes one request per server: ${JSON.stringify(
      {
        status: evidence.impact.references.program?.status,
        reason: evidence.impact.references.program?.reason,
        semantic: semanticKeys.length,
        unique: uniqueKeys.length,
        broken: brokenLocations?.['error'],
        delta: evidence.impact.referencesDelta,
      },
    )}`,
  ])
  const symbols = symbolsFromProgram(evidence.impact.symbols)
  const semanticSymbols = symbols.servers.find((row) => row['server'] === 'semantic')
  const brokenSymbols = symbols.servers.find((row) => row['server'] === 'broken')
  const expectedSymbols = expectedDocumentSymbols(
    SOURCE_FILES['src/registry.mjs'] ?? '',
    'src/registry.mjs',
  )
  const observedSymbols = arrayOf(semanticSymbols?.['symbols']).flatMap((entry) => {
    const row = recordOf(entry)
    if (
      row === undefined ||
      typeof row['name'] !== 'string' ||
      typeof row['kind'] !== 'number' ||
      typeof row['path'] !== 'string' ||
      typeof row['line'] !== 'number' ||
      typeof row['column'] !== 'number'
    )
      return []
    return [
      {
        name: row['name'],
        kind: row['kind'],
        path: row['path'],
        line: row['line'],
        column: row['column'],
      },
    ]
  })
  const workspaceSymbols = symbolsFromProgram(evidence.impact.workspaceSymbols)
  checks.push([
    evidence.impact.symbols.program?.status === 'partial' &&
      evidence.impact.symbols.program?.reason === 'server_error' &&
      JSON.stringify(observedSymbols) === JSON.stringify(expectedSymbols) &&
      brokenSymbols !== undefined &&
      recordOf(brokenSymbols['error'])?.['code'] === 'upstream_error' &&
      evidence.impact.symbolsDelta === 2 &&
      evidence.impact.workspaceSymbols.program?.status === 'partial' &&
      workspaceSymbols.symbols.some(
        (row) => row.name === 'readOwner' && row.path === 'src/registry.mjs',
      ) &&
      evidence.impact.workspaceSymbolsDelta === 2 &&
      programLimit(evidence.impact.limitReferences) &&
      !
      evidence.impact.limitReferences.isError,
    `LSP symbols aggregate all servers and a workspace query, and the tiny budget is a visible limit without error: ${JSON.stringify(
      {
        symbolsStatus: evidence.impact.symbols.program?.status,
        symbols: observedSymbols,
        workspace: workspaceSymbols.symbols,
        limit: evidence.impact.limitReferences.program,
      },
    )}`,
  ])
  const slowServers = arrayOf(recordOf(evidence.impact.slowDiagnostics.program?.value)?.['servers'])
  const slowRow = slowServers.find((row) => recordOf(row)?.['server'] === 'slow')
  const slowError = recordOf(recordOf(slowRow)?.['error'])
  const semanticSlow = slowServers.find((row) => recordOf(row)?.['server'] === 'semantic')
  checks.push([
    evidence.impact.slowDiagnostics.program?.status === 'partial' &&
      evidence.impact.slowDiagnostics.program?.reason === 'server_error' &&
      arrayOf(recordOf(semanticSlow)?.['diagnostics']).length > 0 &&
      slowRow !== undefined &&
      slowError?.['code'] === 'timeout' &&
      (recordOf(slowError?.['data'])?.['reason'] === 'lsp_wait_expired' ||
        slowError?.['reason'] === 'lsp_wait_expired'),
    `LSP diagnostics distinguish one slow server failure inside a partial program value: ${JSON.stringify(
      {
        status: evidence.impact.slowDiagnostics.program?.status,
        reason: evidence.impact.slowDiagnostics.program?.reason,
        slow: slowRow,
      },
    )}`,
  ])
  const expectedKeysSorted = [...expectedRefKeys].toSorted()
  const outcomeKeys = evidence.impact.outcomes.map(
    (row) => `${row.location.path}:${row.location.line}:${row.location.column}`,
  )
  const chainRowsMatch = evidence.impact.outcomes.every((row) => {
    const key = `${row.location.path}:${row.location.line}:${row.location.column}`
    const expectedLine = expectedRefContent.get(key)
    const fileText = row.read.program?.value
    const content =
      typeof fileText === 'string'
        ? (fileText.split('\n')[row.location.line - 1] ?? '').replace(/\r$/u, '')
        : ''
    const alphaOwner = expectedLine === undefined ? undefined : OWNERS_ALPHA[expectedLine.trim()]
    return (
      programComplete(row.read) &&
      row.read.program.value === SOURCE_FILES[row.location.path] &&
      content === expectedLine &&
      ownerValue(row.owner) === alphaOwner &&
      ownerRequestId(row.owner) === key
    )
  })
  const batchId = evidence.impact.batchId
  const traceSubmissions = evidence.traces.alphaMcp
    .filter((entry) => {
      if (entry['method'] !== 'tools/call' || entry['tool'] !== 'owner') return false
      return recordOf(entry['arguments'])?.['batch'] === IMPACT_BATCH_ID
    })
    .flatMap((entry) => {
      const id = recordOf(entry['arguments'])?.['request_id']
      return typeof id === 'string' ? [id] : []
    })
  const traceCompletions = evidence.traces.alphaMcp
    .filter(
      (entry) =>
        entry['method'] === 'tools/call/reply' &&
        entry['tool'] === 'owner' &&
        entry['batch'] === IMPACT_BATCH_ID,
    )
    .flatMap((entry) => (typeof entry['request_id'] === 'string' ? [entry['request_id']] : []))
  const reverseProof =
    batchId === IMPACT_BATCH_ID &&
    traceSubmissions.length === expectedRefs.length &&
    traceCompletions.length === expectedRefs.length &&
    JSON.stringify([...traceSubmissions].toSorted()) === JSON.stringify(expectedKeysSorted) &&
    JSON.stringify([...traceCompletions].toSorted()) === JSON.stringify(expectedKeysSorted) &&
    JSON.stringify(traceCompletions) === JSON.stringify([...traceSubmissions].toReversed()) &&
    JSON.stringify(traceSubmissions) !== JSON.stringify(traceCompletions) &&
    JSON.stringify(evidence.impact.submissionIds) === JSON.stringify(traceSubmissions) &&
    JSON.stringify(evidence.impact.completionIds) === JSON.stringify(traceCompletions)
  checks.push([
    evidence.impact.outcomes.length === expectedRefs.length &&
      new Set(outcomeKeys).size === expectedRefs.length &&
      [...outcomeKeys].toSorted().join('|') === expectedKeysSorted.join('|') &&
      chainRowsMatch &&
      reverseProof &&
      evidence.impact.ownerLoopDelta === expectedRefs.length,
    `deduplicated LSP positions dispatch concurrently with a fixture barrier that completes replies in actual reverse order, carrying per-request identity and expected owner pairs: ${JSON.stringify(
      {
        submissions: traceSubmissions,
        completions: traceCompletions,
        outcomes: outcomeKeys,
        delta: evidence.impact.ownerLoopDelta,
        reverseProof,
      },
    )}`,
  ])
  const betaValue = evidence.impact.betaRead.program?.value
  const betaContent =
    typeof betaValue === 'string'
      ? (
          betaValue.split('\n')[(evidence.impact.outcomes[0]?.location.line ?? 1) - 1] ?? ''
        ).replace(/\r$/u, '')
      : ''
  const firstKey = `${evidence.impact.outcomes[0]?.location.path ?? ''}:${evidence.impact.outcomes[0]?.location.line ?? ''}:${evidence.impact.outcomes[0]?.location.column ?? ''}`
  const alphaFirstContent = expectedRefContent.get(firstKey) ?? ''
  checks.push([
    betaContent === alphaFirstContent &&
      ownerValue(evidence.impact.betaOwner) === OWNERS_BETA[betaContent.trim()] &&
      ownerValue(evidence.impact.betaOwner) !== OWNERS_ALPHA[betaContent.trim()],
    `the same-named MCP owner service on node B answers with its own value for the same observed line: beta=${String(ownerValue(evidence.impact.betaOwner))} expected=${String(OWNERS_BETA[betaContent.trim()])}`,
  ])

  // B2 MCP: structured complete raw JSON, business error distinct, spill keeps program complete.
  const largeValue = recordOf(evidence.impact.large.program?.value)
  const largeContent = recordOf(arrayOf(largeValue?.['content'])[0])
  const largeStructured = recordOf(largeValue?.['structuredContent'])
  const largeSummary = recordOf(evidence.impact.large.value)
  const largeText = largeContent?.['text']
  const largeData = largeStructured?.['data']
  checks.push([
    ownerValue(evidence.impact.outcomes[0]?.owner ?? { isError: true, value: null }) !==
      undefined &&
      evidence.impact.businessError.program?.status === 'complete' &&
      recordOf(evidence.impact.businessError.program?.value)?.['isError'] === true &&
      evidence.impact.large.program?.status === 'complete' &&
      typeof largeText === 'string' &&
      largeText.length === 70_000 &&
      largeStructured?.['marker'] === 'large-ok' &&
      typeof largeData === 'string' &&
      largeData.length === 70_000 &&
      largeSummary !== undefined &&
      typeof largeSummary['bytes'] === 'number' &&
      typeof largeSummary['result'] === 'string' &&
      largeSummary['parts'] !== undefined &&
      evidence.b2.mcp.largeTraceCalls === 1 &&
      programLimit(evidence.impact.limitMcp) &&
      !
      evidence.impact.limitMcp.isError &&
      evidence.impact.normalMcp.program === undefined &&
      displayOwnerValue(evidence.impact.normalMcp) === OWNERS_ALPHA[alphaFirstContent.trim()],
    `MCP program data keeps the raw structured answer and business error while display may spill and limit stays visible: ${JSON.stringify(
      {
        businessStatus: evidence.impact.businessError.program?.status,
        largeStatus: evidence.impact.large.program?.status,
        largeSummary: largeSummary === undefined ? undefined : Object.keys(largeSummary),
        largeCalls: evidence.b2.mcp.largeTraceCalls,
        limit: evidence.impact.limitMcp.program,
        normalProgram: evidence.impact.normalMcp.program,
      },
    )}`,
  ])

  // B2 shell: exact channels, exit code, side effect once, non-UTF8 partial, background receipt.
  const shellSuccess = recordOf(evidence.b2.shell.success.program?.value)
  const shellNonzero = recordOf(evidence.b2.shell.nonzero.program?.value)
  const shellSide = recordOf(evidence.b2.shell.sideEffect.program?.value)
  const shellNonUtf8 = recordOf(evidence.b2.shell.nonUtf8.program?.value)
  checks.push([
    evidence.b2.shell.success.program?.status === 'complete' &&
      shellSuccess?.['stdout'] === 'out-中文\r\nline2\n' &&
      shellSuccess?.['stderr'] === 'err-chan\n' &&
      shellSuccess?.['exit_code'] === 0 &&
      shellSuccess?.['signal'] === null &&
      evidence.b2.shell.nonzero.program?.status === 'complete' &&
      shellNonzero?.['exit_code'] === 7 &&
      shellNonzero?.['stdout'] === 'fail-out' &&
      shellNonzero?.['stderr'] === 'fail-err' &&
      evidence.b2.shell.sideEffect.program?.status === 'complete' &&
      shellSide?.['exit_code'] === 0 &&
      evidence.b2.shell.sideEffectDisk === 'tick\n' &&
      programLimit(evidence.b2.shell.limit) &&
      evidence.b2.shell.background.program === undefined &&
      typeof recordOf(evidence.b2.shell.background.value)?.['id'] === 'string' &&
      evidence.b2.shell.nonUtf8.program?.status === 'partial' &&
      evidence.b2.shell.nonUtf8.program?.reason === 'non_utf8' &&
      shellNonUtf8?.['stdout'] === null &&
      shellNonUtf8?.['stderr'] === '' &&
      shellNonUtf8?.['exit_code'] === 0,
    `shell program data preserves raw channels, non-zero exit, single side effect, visible limit, background receipt-only and non-UTF8 partial: ${JSON.stringify(
      {
        success: evidence.b2.shell.success.program,
        nonzero: evidence.b2.shell.nonzero.program,
        sideEffectDisk: evidence.b2.shell.sideEffectDisk,
        limit: evidence.b2.shell.limit.program,
        backgroundProgram: evidence.b2.shell.background.program,
        nonUtf8: evidence.b2.shell.nonUtf8.program,
      },
    )}`,
  ])

  checks.push(...verifyFilesChecks(evidence))
  checks.push(...verifyRuntimeChecks(evidence, expectedRefs.length))
  return checks
}
