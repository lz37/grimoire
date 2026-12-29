import { IMPACT_BATCH_ID, TINY_BUDGET } from './program-fixtures.ts'
import { arrayOf, lineContentOf, observed, recordOf, trace } from './program-types.ts'

import type {
  Outcome,
  ProgramContext,
  ProgramEvidence,
  ProgramResult,
  ProgramTraces,
} from './program-types.ts'

export interface ImpactCallers {
  readonly roots: { readonly alpha: string; readonly beta: string }
  readonly traces: ProgramTraces
  readonly programCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
  readonly call: (
    agent: string,
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
  readonly semanticCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
}

function locationsOf(value: unknown): { path: string; line: number; column: number }[] {
  const rows: { path: string; line: number; column: number }[] = []
  for (const server of arrayOf(recordOf(value)?.['servers'])) {
    const entry = recordOf(server)
    if (entry === undefined) continue
    for (const location of arrayOf(entry['locations'])) {
      const hit = recordOf(location)
      if (
        hit === undefined ||
        typeof hit['path'] !== 'string' ||
        typeof hit['line'] !== 'number' ||
        typeof hit['column'] !== 'number'
      )
        continue
      rows.push({ path: hit['path'], line: hit['line'], column: hit['column'] })
    }
  }
  return rows
}

function countAlphaOwner(rows: readonly Record<string, unknown>[]): number {
  return rows.filter((entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner')
    .length
}

/** C2 impact plus MCP program data: partial LSP aggregation, reverse reads, owner targets. */
export async function runImpactExercise(
  input: ImpactCallers,
): Promise<{ impact: ProgramEvidence['impact']; mcp: ProgramEvidence['b2']['mcp'] }> {
  const { traces, programCall, call, semanticCall } = input
  const diagnostics = observed(
    await programCall('lsp_diagnostics', {
      target: 'ws:alpha',
      path: 'src/registry.mjs',
      timeout_ms: 10000,
    }),
  )
  const refsBefore = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'textDocument/references',
  ).length
  const references = observed(
    await programCall('lsp_references', {
      target: 'ws:alpha',
      path: 'src/registry.mjs',
      line: 1,
      column: 14,
      timeout_ms: 10000,
      selector: ['1-1'],
    }),
  )
  const refsAfter = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'textDocument/references',
  ).length
  const symbolsBefore = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'textDocument/documentSymbol',
  ).length
  const symbols = observed(
    await programCall('lsp_symbols', {
      target: 'ws:alpha',
      path: 'src/registry.mjs',
      timeout_ms: 10000,
    }),
  )
  const symbolsAfter = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'textDocument/documentSymbol',
  ).length
  const workspaceBefore = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'workspace/symbol',
  ).length
  const workspaceSymbols = observed(
    await programCall('lsp_symbols', {
      target: 'ws:alpha',
      path: '*',
      query: 'readOwner',
      timeout_ms: 10000,
    }),
  )
  const workspaceAfter = trace(traces.alphaLsp).filter(
    (entry) => entry['method'] === 'workspace/symbol',
  ).length
  const limitReferences = observed(
    await programCall(
      'lsp_references',
      {
        target: 'ws:alpha',
        path: 'src/registry.mjs',
        line: 1,
        column: 14,
        timeout_ms: 10000,
      },
      { maxBytes: TINY_BUDGET },
    ),
  )
  const slowDiagnostics = observed(
    await semanticCall('lsp_diagnostics', {
      target: 'ws:slow-a',
      path: 'src/registry.mjs',
      timeout_ms: 10000,
    }),
  )
  const extracted = locationsOf(references.program?.value)
  const unique = new Map<string, { path: string; line: number; column: number }>()
  for (const location of extracted) {
    unique.set(`${location.path}:${location.line}:${location.column}`, location)
  }
  const ordered = [...unique.values()].toSorted(
    (left, right) =>
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) ||
      left.line - right.line ||
      left.column - right.column,
  )
  const readRows = await Promise.all(
    ordered.map(async (location) => ({
      location,
      read: observed(await programCall('read', { target: 'ws:alpha', path: location.path })),
    })),
  )
  const contents = readRows.map(({ location, read }) => {
    const fileText = read.program?.value
    return typeof fileText === 'string' ? lineContentOf(fileText, location.line) : ''
  })
  const ownerLoopStart = countAlphaOwner(trace(traces.alphaMcp))
  const outcomes: Outcome[] = await Promise.all(
    readRows.map(async ({ location, read }, index) => {
      const key = `${location.path}:${location.line}:${location.column}`
      const owner = observed(
        await programCall('mcp_tool_call', {
          target: 'ws:alpha',
          server: 'owner',
          tool: 'owner',
          arguments: {
            text: contents[index] ?? '',
            request_id: key,
            batch: IMPACT_BATCH_ID,
            total: readRows.length,
          },
          timeout_ms: 5_000,
        }),
      )
      return { location, read, owner }
    }),
  )
  const ownerLoopEnd = countAlphaOwner(trace(traces.alphaMcp))
  const traceRows = trace(traces.alphaMcp)
  const submissionIds = traceRows
    .filter((entry) => {
      if (entry['method'] !== 'tools/call' || entry['tool'] !== 'owner') return false
      return recordOf(entry['arguments'])?.['batch'] === IMPACT_BATCH_ID
    })
    .flatMap((entry) => {
      const id = recordOf(entry['arguments'])?.['request_id']
      return typeof id === 'string' ? [id] : []
    })
  const completionIds = traceRows
    .filter(
      (entry) =>
        entry['method'] === 'tools/call/reply' &&
        entry['tool'] === 'owner' &&
        entry['batch'] === IMPACT_BATCH_ID,
    )
    .flatMap((entry) => (typeof entry['request_id'] === 'string' ? [entry['request_id']] : []))
  const probeLocation = outcomes[0]?.location ?? { path: 'src/registry.mjs', line: 1, column: 14 }
  const probeContent = contents[0] ?? ''
  const betaRead = observed(
    await programCall('read', { target: 'ws:beta', path: probeLocation.path }),
  )
  const betaOwner = observed(
    await programCall('mcp_tool_call', {
      target: 'ws:beta',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeContent },
      timeout_ms: 5_000,
    }),
  )
  const businessError = observed(
    await programCall('mcp_tool_call', {
      target: 'ws:beta',
      server: 'owner',
      tool: 'owner',
      arguments: { text: 'unregistered program line' },
      timeout_ms: 5_000,
    }),
  )
  const largeBefore = trace(traces.alphaMcp).filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'large',
  ).length
  const large = observed(
    await programCall('mcp_tool_call', {
      target: 'ws:alpha',
      server: 'owner',
      tool: 'large',
      arguments: { size: 70_000 },
      timeout_ms: 5_000,
    }),
  )
  const largeAfter = trace(traces.alphaMcp).filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'large',
  ).length
  const limitMcp = observed(
    await programCall(
      'mcp_tool_call',
      {
        target: 'ws:alpha',
        server: 'owner',
        tool: 'owner',
        arguments: { text: probeContent },
        timeout_ms: 5_000,
      },
      { maxBytes: TINY_BUDGET },
    ),
  )
  const normalMcp = observed(
    await call('program', 'mcp_tool_call', {
      target: 'ws:alpha',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeContent },
      timeout_ms: 5_000,
    }),
  )
  const impact: ProgramEvidence['impact'] = {
    diagnostics,
    references,
    referencesDelta: refsAfter - refsBefore,
    symbols,
    symbolsDelta: symbolsAfter - symbolsBefore,
    workspaceSymbols,
    workspaceSymbolsDelta: workspaceAfter - workspaceBefore,
    limitReferences,
    slowDiagnostics,
    outcomes,
    submissionIds,
    completionIds,
    batchId: IMPACT_BATCH_ID,
    ownerLoopDelta: ownerLoopEnd - ownerLoopStart,
    betaOwner,
    betaRead,
    businessError,
    large,
    limitMcp,
    normalMcp,
    invisibleDenied: observed({ value: null, isError: false }),
    invisibleMcpBefore: 0,
    invisibleMcpAfter: 0,
    revokedRead: observed({ value: null, isError: false }),
    revokedMcp: observed({ value: null, isError: false }),
    betaMcpBeforeRevoke: 0,
    betaMcpAfterRevoke: 0,
  }
  const mcp: ProgramEvidence['b2']['mcp'] = {
    owner: outcomes[0]?.owner ?? observed({ value: null }),
    businessError,
    large,
    largeTraceCalls: largeAfter - largeBefore,
    limit: limitMcp,
    normal: normalMcp,
    normalProgram: normalMcp.program !== undefined,
  }
  return { impact, mcp }
}
