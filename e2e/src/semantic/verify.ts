import { INVISIBLE_SECRET, OWNERS_ALPHA, OWNERS_BETA, expectedReferences } from './fixtures.ts'

import type { Check } from '../mode/scenario.ts'

import type { SemanticEvidence } from './harness.ts'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

interface ServerFacts {
  readonly server: string
  readonly locations: readonly {
    readonly path: string
    readonly line: number
    readonly column: number
  }[]
  readonly diagnostics: readonly unknown[]
  readonly error: Record<string, unknown> | undefined
  readonly raw: Record<string, unknown>
}

function traceText(entry: Record<string, unknown>): string {
  const args = recordOf(entry['arguments'])
  return typeof args?.['text'] === 'string' ? args['text'] : ''
}

function countTrace(
  rows: readonly Record<string, unknown>[],
  fixture: string,
  method: string,
): number {
  return rows.filter((entry) => entry['fixture'] === fixture && entry['method'] === method).length
}

function serversOf(value: unknown): ServerFacts[] {
  return arrayOf(recordOf(value)?.['servers']).flatMap((entry) => {
    const row = recordOf(entry)
    if (row === undefined || typeof row['server'] !== 'string') return []
    const locations = arrayOf(row['locations']).flatMap((location) => {
      const hit = recordOf(location)
      if (
        hit === undefined ||
        typeof hit['path'] !== 'string' ||
        typeof hit['line'] !== 'number' ||
        typeof hit['column'] !== 'number'
      )
        return []
      return [{ path: hit['path'], line: hit['line'], column: hit['column'] }]
    })
    return [
      {
        server: row['server'],
        locations,
        diagnostics: arrayOf(row['diagnostics']),
        error: recordOf(row['error']),
        raw: row,
      },
    ]
  })
}

/**
 * Judge the observed structured tool results against the seeded source data.
 * Expected references and owners are computed from the fixture itself, never
 * from the harness's observed values or from Markdown pages.
 */
export function verifySemantic(evidence: SemanticEvidence | undefined): Check[] {
  const checks: Check[] = []
  if (evidence === undefined) return [[false, 'semantic harness produced no evidence']]

  const expected = expectedReferences()
  const expectedKeys = expected.map((row) => `${row.path}:${row.line}:${row.column}`)
  const expectedContent = new Map(
    expected.map((row) => [`${row.path}:${row.line}:${row.column}`, row.content]),
  )
  const expectedOwners = new Map(
    expected.map((row) => [
      `${row.path}:${row.line}:${row.column}`,
      OWNERS_ALPHA[row.content.trim()] ?? '',
    ]),
  )

  const diagnosticServers = serversOf(evidence.alpha.diagnostics)
  const semanticDiagnostics = diagnosticServers.find((row) => row.server === 'semantic')
  const brokenDiagnostics = diagnosticServers.find((row) => row.server === 'broken')
  checks.push([
    semanticDiagnostics !== undefined &&
      semanticDiagnostics.error === undefined &&
      semanticDiagnostics.diagnostics.length > 0 &&
      brokenDiagnostics !== undefined &&
      brokenDiagnostics.error === undefined &&
      brokenDiagnostics.diagnostics.length > 0,
    `diagnostics establish tracking on both alpha servers: ${JSON.stringify(
      diagnosticServers.map((row) => ({
        server: row.server,
        diagnostics: row.diagnostics.length,
        error: row.error,
      })),
    )}`,
  ])

  const slowServers = serversOf(evidence.slow.diagnostics)
  const slowSemantic = slowServers.find((row) => row.server === 'semantic')
  const slowServer = slowServers.find((row) => row.server === 'slow')
  const slowReason = recordOf(slowServer?.error?.['data'])?.['reason']
  checks.push([
    slowSemantic !== undefined &&
      slowSemantic.error === undefined &&
      slowSemantic.diagnostics.length > 0 &&
      slowServer !== undefined &&
      slowServer.error !== undefined &&
      (slowServer.error['code'] === 'timeout' || slowReason === 'lsp_wait_expired'),
    `one LSP reports a per-server timeout while the other succeeds: ${JSON.stringify(
      slowServers.map((row) => ({
        server: row.server,
        diagnostics: row.diagnostics.length,
        error: row.error,
      })),
    )}`,
  ])

  const referenceServers = serversOf(evidence.alpha.references)
  const semanticReferences = referenceServers.find((row) => row.server === 'semantic')
  const brokenReferences = referenceServers.find((row) => row.server === 'broken')
  const observedKeys = (semanticReferences?.locations ?? []).map(
    (row) => `${row.path}:${row.line}:${row.column}`,
  )
  const observedUnique = [...new Set(observedKeys)].toSorted()
  checks.push([
    semanticReferences !== undefined &&
      semanticReferences.error === undefined &&
      observedKeys.length === expected.length + 1 &&
      observedUnique.length === expected.length,
    `structured reference facts preserve one duplicate and keep ${expected.length} unique hits: ${JSON.stringify(
      observedKeys,
    )}`,
  ])
  checks.push([
    JSON.stringify(observedUnique) === JSON.stringify(expectedKeys.toSorted()),
    `structured references match independently seeded locations (no decoy, no comment/string): observed ${JSON.stringify(
      observedUnique,
    )} expected ${JSON.stringify(expectedKeys.toSorted())}`,
  ])
  const brokenError = brokenReferences?.error
  const brokenData = recordOf(brokenError?.['data'])
  checks.push([
    brokenReferences !== undefined &&
      brokenReferences.locations.length === 0 &&
      brokenError !== undefined &&
      brokenError['code'] === 'upstream_error' &&
      brokenData?.['reason'] === 'lsp_navigation_failed' &&
      brokenData?.['server'] === 'broken' &&
      brokenData?.['code'] === -32603 &&
      typeof brokenError['message'] === 'string' &&
      brokenError['message'].includes('semantic index unavailable for this workspace'),
    `the broken server reports its own upstream navigation failure beside semantic hits: ${JSON.stringify(
      brokenError,
    )}`,
  ])

  const readKeys = evidence.alpha.reads.map((row) => `${row.path}:${row.line}:${row.column}`)
  const readsMatch = evidence.alpha.reads.every(
    (row) =>
      row.content === expectedContent.get(`${row.path}:${row.line}:${row.column}`) &&
      row.content.length > 0,
  )
  checks.push([
    evidence.alpha.reads.length === expected.length &&
      JSON.stringify(readKeys.toSorted()) === JSON.stringify(expectedKeys.toSorted()) &&
      readsMatch &&
      !readKeys.some((key) => key.startsWith('src/decoy.mjs:')),
    `each structured hit is read and its raw line matches the seeded source: ${JSON.stringify(
      evidence.alpha.reads.map((row) => ({
        key: `${row.path}:${row.line}:${row.column}`,
        content: row.content,
      })),
    )}`,
  ])

  const ownerRowsMatch = evidence.alpha.owners.every((row) => {
    const key = `${row.path}:${row.line}:${row.column}`
    return (
      row.target === 'ws:alpha' &&
      row.content === expectedContent.get(key) &&
      row.owner !== undefined &&
      row.owner === expectedOwners.get(key) &&
      row.owner !== 'decoy-team'
    )
  })
  checks.push([
    evidence.alpha.owners.length === expected.length &&
      new Set(evidence.alpha.owners.map((row) => `${row.path}:${row.line}:${row.column}`)).size ===
        expected.length &&
      ownerRowsMatch,
    `MCP owner lookup uses each read line content and matches seeded owners: ${JSON.stringify(
      evidence.alpha.owners.map((row) => ({
        key: `${row.path}:${row.line}:${row.column}`,
        content: row.content,
        owner: row.owner,
      })),
    )}`,
  ])

  const ownerTraceCalls = evidence.traces['alphaMcp']?.filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner',
  )
  const traceTexts = (ownerTraceCalls ?? []).map(traceText)
  checks.push([
    (ownerTraceCalls?.length ?? -1) === expected.length &&
      JSON.stringify(traceTexts.toSorted()) ===
        JSON.stringify(evidence.alpha.owners.map((row) => row.content).toSorted()),
    `the target's MCP fixture actually received the ${expected.length} read line contents: ${JSON.stringify(
      traceTexts,
    )}`,
  ])

  const alphaLsp = evidence.traces['alphaLsp'] ?? []
  const referenceRequests = alphaLsp.filter(
    (entry) => entry['method'] === 'textDocument/references',
  )
  const initializes = alphaLsp.filter((entry) => entry['method'] === 'initialize')
  const referencesByServer = {
    semantic: countTrace(alphaLsp, 'semantic', 'textDocument/references'),
    broken: countTrace(alphaLsp, 'broken', 'textDocument/references'),
  }
  const initializesByServer = {
    semantic: countTrace(alphaLsp, 'semantic', 'initialize'),
    broken: countTrace(alphaLsp, 'broken', 'initialize'),
  }
  const openedByServer = {
    semantic: countTrace(alphaLsp, 'semantic', 'textDocument/didOpen'),
    broken: countTrace(alphaLsp, 'broken', 'textDocument/didOpen'),
  }
  checks.push([
    referencesByServer.semantic === 1 &&
      referencesByServer.broken === 1 &&
      initializesByServer.semantic === 1 &&
      initializesByServer.broken === 1 &&
      openedByServer.semantic >= 1 &&
      openedByServer.broken >= 1 &&
      referenceRequests.length === 2 &&
      initializes.length === 2,
    `one LSP references call per tracked server and no replay for the machine response: references=${JSON.stringify(referencesByServer)} total=${referenceRequests.length} initialize=${JSON.stringify(initializesByServer)} total=${initializes.length} didOpen=${JSON.stringify(openedByServer)}`,
  ])

  const betaContent = evidence.beta.owner.content
  const betaKey = `${evidence.beta.owner.path}:${evidence.beta.owner.line}:${evidence.beta.owner.column}`
  const alphaMatch = evidence.alpha.owners.find(
    (row) => `${row.path}:${row.line}:${row.column}` === betaKey,
  )
  const alphaOwner = alphaMatch?.owner
  const betaTrace = evidence.traces['betaMcp']?.filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner',
  )
  const betaTraceTexts = (betaTrace ?? []).map(traceText)
  checks.push([
    betaContent.length > 0 &&
      alphaMatch !== undefined &&
      alphaMatch.target === 'ws:alpha' &&
      evidence.beta.owner.target === 'ws:beta' &&
      betaContent === alphaMatch.content &&
      evidence.beta.owner.owner === OWNERS_BETA[betaContent.trim()] &&
      evidence.beta.owner.owner !== OWNERS_ALPHA[betaContent.trim()] &&
      evidence.beta.owner.owner !== alphaOwner &&
      betaTraceTexts[0] === betaContent,
    `the same-named service on ws:beta returns its own value for the exact same observed line content: alpha=${String(
      alphaOwner,
    )} content=${JSON.stringify(alphaMatch?.content)} beta=${String(
      evidence.beta.owner.owner,
    )} betaContent=${JSON.stringify(betaContent)}`,
  ])

  checks.push([
    evidence.beta.unknownRejected &&
      betaTraceTexts.length === 2 &&
      betaTraceTexts[1] === 'unregistered line',
    'MCP business rejection on beta stays distinct from target denial',
  ])
  const invisibleRecord = recordOf(evidence.invisible)
  const invisibleSetup = recordOf(invisibleRecord?.['setup'])
  const invisibleTrace = recordOf(invisibleRecord?.['trace'])
  const setupServers = serversOf(invisibleSetup?.['diagnostics'])
  const setupSemantic = setupServers.find(
    (row) => row.server === 'semantic' && row.error === undefined && row.diagnostics.length > 0,
  )
  checks.push([
    invisibleSetup?.['opened'] === true &&
      setupSemantic !== undefined &&
      invisibleSetup?.['mcpOwnerHealthy'] === true,
    `the invisible workspace is opened and its fixtures are initialized and health-checked under setup before managed denial: ${JSON.stringify(
      {
        opened: invisibleSetup?.['opened'],
        mcpOwnerHealthy: invisibleSetup?.['mcpOwnerHealthy'],
        servers: setupServers.map((row) => ({
          server: row.server,
          diagnostics: row.diagnostics.length,
          error: row.error,
        })),
      },
    )}`,
  ])

  const rawInvisibleTrace = evidence.traces['invisibleMcp']
  const tracePresent = Array.isArray(rawInvisibleTrace)
  const traceRows: readonly Record<string, unknown>[] = Array.isArray(rawInvisibleTrace)
    ? rawInvisibleTrace
    : []
  const setupEntryCount = invisibleTrace?.['setupEntries']
  const setupCount =
    typeof setupEntryCount === 'number' &&
    Number.isSafeInteger(setupEntryCount) &&
    setupEntryCount > 0 &&
    setupEntryCount <= traceRows.length
      ? setupEntryCount
      : undefined
  const setupRows = setupCount === undefined ? [] : traceRows.slice(0, setupCount)
  const managedRows = setupCount === undefined ? traceRows : traceRows.slice(setupCount)
  const initializeIndex = setupRows.findIndex((entry) => entry['method'] === 'initialize')
  const setupOwnerCalls = setupRows.filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner',
  )
  const setupTraceMatches =
    initializeIndex >= 0 &&
    setupRows.every((entry) => !Object.hasOwn(entry, 'decodeError')) &&
    setupRows.filter((entry) => entry['method'] === 'tools/call').length === 1 &&
    setupOwnerCalls.length === 1 &&
    setupOwnerCalls.map(traceText)[0] === betaContent &&
    setupRows.findIndex((entry) => entry['method'] === 'tools/call') > initializeIndex
  const entriesAfter = invisibleTrace?.['entriesAfter']
  const traceTrustworthy =
    tracePresent &&
    invisibleTrace?.['existsBefore'] === true &&
    invisibleTrace?.['existsAfter'] === true &&
    invisibleTrace?.['wellFormedBefore'] === true &&
    invisibleTrace?.['wellFormedAfter'] === true &&
    invisibleTrace?.['preservedPrefix'] === true &&
    setupCount !== undefined &&
    entriesAfter === setupCount &&
    entriesAfter === traceRows.length &&
    invisibleTrace?.['arrivalsAfterSetup'] === 0 &&
    managedRows.length === 0 &&
    setupTraceMatches
  checks.push([
    traceTrustworthy,
    `the invisible MCP trace is a well-formed setup baseline with zero arrivals after denial: ${JSON.stringify(
      {
        tracePresent,
        existsBefore: invisibleTrace?.['existsBefore'],
        existsAfter: invisibleTrace?.['existsAfter'],
        wellFormedBefore: invisibleTrace?.['wellFormedBefore'],
        wellFormedAfter: invisibleTrace?.['wellFormedAfter'],
        preservedPrefix: invisibleTrace?.['preservedPrefix'],
        setupEntries: setupEntryCount,
        entriesAfter,
        rows: traceRows.length,
        arrivalsAfterSetup: invisibleTrace?.['arrivalsAfterSetup'],
        setupCalls: setupOwnerCalls.length,
      },
    )}`,
  ])

  const leaked = JSON.stringify(evidence).includes(INVISIBLE_SECRET)
  checks.push([
    invisibleRecord?.['denied'] === true &&
      invisibleRecord?.['code'] === 'target_denied' &&
      setupCount !== undefined &&
      managedRows.length === 0 &&
      invisibleTrace?.['arrivalsAfterSetup'] === 0 &&
      !leaked,
    `the managed agent's invisible target is refused with target_denied before any downstream MCP call and without leaking hidden data: ${JSON.stringify(
      {
        denied: invisibleRecord?.['denied'],
        code: invisibleRecord?.['code'],
        arrivalsAfterSetup: invisibleTrace?.['arrivalsAfterSetup'],
        managedRows: managedRows.length,
        leaked,
      },
    )}`,
  ])

  return checks
}
