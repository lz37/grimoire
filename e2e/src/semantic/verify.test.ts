import assert from 'node:assert/strict'
import test from 'node:test'

import { INVISIBLE_SECRET, OWNERS_ALPHA, OWNERS_BETA, expectedReferences } from './fixtures.ts'
import { verifySemantic } from './verify.ts'

import type { Check } from '../mode/scenario.ts'

const DIAGNOSTIC = { message: 'fixture diagnostic', severity: 2 }

interface TestReferenceServer {
  server: string
  locations: {
    path: string
    line: number
    column: number
  }[]
  error?: Record<string, unknown>
}

interface TestEvidence {
  alpha: {
    diagnostics: unknown
    references: { servers: TestReferenceServer[] }
    reads: {
      path: string
      line: number
      column: number
      content: string
    }[]
    owners: {
      target: string
      path: string
      line: number
      column: number
      content: string
      owner: string | undefined
      raw: unknown
    }[]
  }
  slow: { diagnostics: unknown }
  beta: {
    owner: {
      target: string
      path: string
      line: number
      column: number
      content: string
      owner: string | undefined
      raw: unknown
    }
    unknownRejected: boolean
  }
  invisible: {
    setup: {
      opened: boolean
      diagnostics: unknown
      mcpOwnerHealthy: boolean
    }
    denied: boolean
    code?: string
    message?: string
    raw: unknown
    text?: string
    trace: {
      existsBefore: boolean
      existsAfter: boolean
      wellFormedBefore: boolean
      wellFormedAfter: boolean
      preservedPrefix: boolean
      setupEntries: number
      arrivalsAfterSetup: number
      entriesAfter: number
    }
  }
  traces: Record<string, Record<string, unknown>[]>
}

function lspRow(fixture: string, method: string): Record<string, unknown> {
  return { fixture, method, id: 1, params: {} }
}

function numberedLspRow(fixture: string, method: string, id: number): Record<string, unknown> {
  return { fixture, method, id, params: {} }
}

function goodEvidence(): TestEvidence {
  const expected = expectedReferences()
  const first = expected[0]
  const alphaContent = first.content
  const betaOwner = OWNERS_BETA[alphaContent.trim()] ?? ''
  const invisibleTraceRows: Record<string, unknown>[] = [
    { method: 'initialize', id: 1, params: {} },
    { method: 'notifications/initialized', id: null },
    { method: 'tools/list', id: 2 },
    {
      method: 'tools/call',
      tool: 'owner',
      arguments: { text: alphaContent },
    },
  ]
  return {
    alpha: {
      diagnostics: {
        servers: [
          { server: 'semantic', locations: [], diagnostics: [DIAGNOSTIC] },
          { server: 'broken', locations: [], diagnostics: [DIAGNOSTIC] },
        ],
      },
      references: {
        servers: [
          {
            server: 'semantic',
            locations: [...expected, expected[expected.length - 1]].map((row) => ({
              path: row.path,
              line: row.line,
              column: row.column,
            })),
          },
          {
            server: 'broken',
            locations: [],
            error: {
              code: 'upstream_error',
              message:
                'language server broken refused textDocument/references: semantic index unavailable for this workspace',
              data: {
                reason: 'lsp_navigation_failed',
                server: 'broken',
                method: 'textDocument/references',
                code: -32603,
              },
            },
          },
        ],
      },
      reads: expected.map((row) => ({
        path: row.path,
        line: row.line,
        column: row.column,
        content: row.content,
      })),
      owners: expected.map((row) => {
        const owner = OWNERS_ALPHA[row.content.trim()] ?? ''
        return {
          target: 'ws:alpha',
          path: row.path,
          line: row.line,
          column: row.column,
          content: row.content,
          owner,
          raw: { structuredContent: { owner } },
        }
      }),
    },
    slow: {
      diagnostics: {
        servers: [
          { server: 'semantic', locations: [], diagnostics: [DIAGNOSTIC] },
          {
            server: 'slow',
            locations: [],
            diagnostics: [],
            error: { code: 'timeout', data: { reason: 'lsp_wait_expired' } },
          },
        ],
      },
    },
    beta: {
      owner: {
        target: 'ws:beta',
        path: first.path,
        line: first.line,
        column: first.column,
        content: alphaContent,
        owner: betaOwner,
        raw: { structuredContent: { owner: betaOwner } },
      },
      unknownRejected: true,
    },
    invisible: {
      setup: {
        opened: true,
        diagnostics: {
          servers: [{ server: 'semantic', locations: [], diagnostics: [DIAGNOSTIC] }],
        },
        mcpOwnerHealthy: true,
      },
      denied: true,
      code: 'target_denied',
      message: "ws:invisible-b is outside this agent's permissions",
      raw: {
        code: 'target_denied',
        message: "ws:invisible-b is outside this agent's permissions",
        data: { target: 'ws:invisible-b' },
      },
      text: "target_denied: ws:invisible-b is outside this agent's permissions",
      trace: {
        existsBefore: true,
        existsAfter: true,
        wellFormedBefore: true,
        wellFormedAfter: true,
        preservedPrefix: true,
        setupEntries: invisibleTraceRows.length,
        arrivalsAfterSetup: 0,
        entriesAfter: invisibleTraceRows.length,
      },
    },
    traces: {
      alphaLsp: [
        lspRow('semantic', 'initialize'),
        lspRow('semantic', 'textDocument/didOpen'),
        lspRow('semantic', 'textDocument/references'),
        lspRow('broken', 'initialize'),
        lspRow('broken', 'textDocument/didOpen'),
        lspRow('broken', 'textDocument/references'),
      ],
      alphaMcp: expected.map((row) => ({
        method: 'tools/call',
        tool: 'owner',
        arguments: { text: row.content },
      })),
      slowLsp: [],
      betaLsp: [],
      betaMcp: [
        { method: 'tools/call', tool: 'owner', arguments: { text: alphaContent } },
        { method: 'tools/call', tool: 'owner', arguments: { text: 'unregistered line' } },
      ],
      invisibleLsp: [{ fixture: 'semantic', method: 'initialize', id: 1, params: {} }],
      invisibleMcp: invisibleTraceRows,
    },
  }
}

function assertFails(evidence: TestEvidence, pattern: RegExp): Check[] {
  const failed = verifySemantic(evidence).filter(([ok]) => !ok)
  assert.ok(
    failed.some(([, detail]) => pattern.test(detail)),
    `expected a failing check matching ${pattern}: ${JSON.stringify(failed)}`,
  )
  return failed
}

await test('semantic verification accepts complete per-server evidence with a healthy invisible setup baseline', () => {
  const checks = verifySemantic(goodEvidence())
  assert.deepEqual(
    checks.filter(([ok]) => !ok),
    [],
  )
})

await test('semantic verification rejects missing or malformed invisible MCP traces', () => {
  const missingFile = goodEvidence()
  missingFile.invisible.trace = {
    existsBefore: false,
    existsAfter: false,
    wellFormedBefore: false,
    wellFormedAfter: false,
    preservedPrefix: false,
    setupEntries: 0,
    arrivalsAfterSetup: -1,
    entriesAfter: 0,
  }
  missingFile.traces.invisibleMcp = []
  assertFails(missingFile, /invisible MCP trace/u)

  const missingKey = goodEvidence()
  delete missingKey.traces['invisibleMcp']
  assertFails(missingKey, /invisible MCP trace/u)

  const emptyBaseline = goodEvidence()
  emptyBaseline.traces.invisibleMcp = []
  emptyBaseline.invisible.trace.setupEntries = 0
  emptyBaseline.invisible.trace.entriesAfter = 0
  assertFails(emptyBaseline, /invisible MCP trace/u)

  const malformed = goodEvidence()
  malformed.invisible.trace.wellFormedAfter = false
  assertFails(malformed, /invisible MCP trace/u)

  const truncatedPrefix = goodEvidence()
  truncatedPrefix.invisible.trace.preservedPrefix = false
  assertFails(truncatedPrefix, /invisible MCP trace/u)
})

await test('semantic verification rejects startup failure and missing invisible health checks', () => {
  const unhealthyOwner = goodEvidence()
  unhealthyOwner.invisible.setup.mcpOwnerHealthy = false
  assertFails(unhealthyOwner, /health-checked under setup/u)

  const unhealthyLsp = goodEvidence()
  unhealthyLsp.invisible.setup.diagnostics = {
    servers: [
      {
        server: 'semantic',
        locations: [],
        diagnostics: [],
        error: { code: 'lsp_unavailable' },
      },
    ],
  }
  assertFails(unhealthyLsp, /health-checked under setup/u)

  const notOpened = goodEvidence()
  notOpened.invisible.setup.opened = false
  assertFails(notOpened, /health-checked under setup/u)
})

await test('semantic verification rejects unexpected invocation during setup or after managed denial', () => {
  const afterDenial = goodEvidence()
  afterDenial.traces.invisibleMcp.push({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: afterDenial.beta.owner.content },
  })
  afterDenial.invisible.trace.entriesAfter = afterDenial.traces.invisibleMcp.length
  afterDenial.invisible.trace.arrivalsAfterSetup = 1
  assertFails(afterDenial, /invisible MCP trace/u)

  const duringSetup = goodEvidence()
  duringSetup.traces.invisibleMcp.push({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: duringSetup.beta.owner.content },
  })
  duringSetup.invisible.trace.setupEntries = duringSetup.traces.invisibleMcp.length
  duringSetup.invisible.trace.entriesAfter = duringSetup.traces.invisibleMcp.length
  assertFails(duringSetup, /invisible MCP trace/u)
})

await test('semantic verification rejects a setup failure or leak in place of the managed target denial', () => {
  const notDenied = goodEvidence()
  notDenied.invisible.denied = false
  notDenied.invisible.code = 'target_invalid'
  assertFails(notDenied, /refused with target_denied/u)

  const leakedText = goodEvidence()
  leakedText.invisible.text = `target_denied: ${INVISIBLE_SECRET}`
  assertFails(leakedText, /without leaking hidden data/u)

  const leakedRaw = goodEvidence()
  leakedRaw.invisible.raw = { code: 'target_denied', data: { owner: INVISIBLE_SECRET } }
  assertFails(leakedRaw, /without leaking hidden data/u)
})

await test('semantic verification requires beta to return the exact alpha line content', () => {
  const evidence = goodEvidence()
  const expected = expectedReferences()
  const other = expected[1]
  evidence.beta.owner.content = other.content
  evidence.beta.owner.owner = OWNERS_BETA[other.content.trim()] ?? ''
  evidence.traces.betaMcp[0] = {
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: other.content },
  }
  assertFails(evidence, /exact same observed line content/u)
})

await test('semantic verification counts LSP requests per fixture server and checks the broken server failure', () => {
  const combinedOnly = goodEvidence()
  combinedOnly.traces.alphaLsp = [
    numberedLspRow('semantic', 'initialize', 1),
    numberedLspRow('semantic', 'initialize', 2),
    numberedLspRow('semantic', 'textDocument/didOpen', 3),
    numberedLspRow('semantic', 'textDocument/didOpen', 4),
    numberedLspRow('semantic', 'textDocument/references', 5),
    numberedLspRow('semantic', 'textDocument/references', 6),
  ]
  assertFails(combinedOnly, /one LSP references call per tracked server/u)

  const genericFailure = goodEvidence()
  const broken = genericFailure.alpha.references.servers.find((row) => row.server === 'broken')
  assert.ok(broken !== undefined && broken.error !== undefined)
  broken.error = {
    code: 'upstream_error',
    message: 'language server broken refused textDocument/references: something else',
    data: {
      reason: 'lsp_navigation_failed',
      server: 'broken',
      method: 'textDocument/references',
      code: -32601,
    },
  }
  assertFails(genericFailure, /broken server reports its own upstream navigation failure/u)
})

await test('semantic verification rejects no evidence', () => {
  assert.deepEqual(verifySemantic(undefined), [[false, 'semantic harness produced no evidence']])
})
