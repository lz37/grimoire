import { INVISIBLE_SECRET } from './fixtures.ts'
import { BUDGET_FRESH, programFilesFor } from './program-fixtures.ts'
import {
  errorOf,
  programComplete,
  programLimit,
  reasonOf,
  recordOf,
} from './program-verify-util.ts'

import type { Check } from '../mode/scenario.ts'

import type { ProgramEvidence } from './program-types.ts'

/** Runtime checks: denied/revoked paths, budget counters/denials and real binding passthrough. */
export function verifyRuntimeChecks(evidence: ProgramEvidence, expectedRefCount: number): Check[] {
  const checks: Check[] = []
  const impact = evidence.impact
  const invisibleDenied = impact.invisibleDenied
  const revokedRead = impact.revokedRead
  const revokedMcp = impact.revokedMcp
  const alphaOwnerTrace = evidence.traces.alphaMcp.filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner',
  )
  const betaOwnerTrace = evidence.traces.betaMcp.filter(
    (entry) => entry['method'] === 'tools/call' && entry['tool'] === 'owner',
  )
  const leaked = JSON.stringify(evidence).includes(INVISIBLE_SECRET)
  checks.push([
    
    invisibleDenied.isError &&
      errorOf(invisibleDenied)?.['code'] === 'target_denied' &&
      invisibleDenied.program === undefined &&
      impact.invisibleMcpBefore === impact.invisibleMcpAfter &&
      
      revokedRead.isError &&
      errorOf(revokedRead)?.['code'] === 'target_denied' &&
      revokedRead.program === undefined &&
      
      revokedMcp.isError &&
      errorOf(revokedMcp)?.['code'] === 'target_denied' &&
      revokedMcp.program === undefined &&
      impact.betaMcpBeforeRevoke === impact.betaMcpAfterRevoke &&
      !leaked &&
      alphaOwnerTrace.length === expectedRefCount + 2 &&
      betaOwnerTrace.length === 2 &&
      recordOf(betaOwnerTrace[1]?.['arguments'])?.['text'] === 'unregistered program line',
    `unpermitted and revoked targets are refused before downstream arrival, with exact target counts and no leaked hidden fact: ${JSON.stringify(
      {
        invisible: invisibleDenied.value,
        revoked: revokedRead.value,
        alphaOwnerCalls: alphaOwnerTrace.length,
        betaOwnerCalls: betaOwnerTrace.length,
        leaked,
      },
    )}`,
  ])

  const shared = evidence.budgetRun.shared
  const programAgent = shared.agents['program']
  const nodeKeys = Object.keys(shared.nodes).toSorted()
  const serviceRows = Object.entries(shared.services)
  const nodeCallSum = Object.values(shared.nodes).reduce((sum, row) => sum + row.calls, 0)
  const serviceCallSum = serviceRows.reduce((sum, [, row]) => sum + row.calls, 0)
  const maxCalls = evidence.budgetRun.maxCalls
  const bytes = evidence.budgetRun.bytes
  checks.push([
    shared.calls > 0 &&
      shared.completed > 0 &&
      shared.completed <= shared.calls &&
      shared.bytes > 0 &&
      shared.running === 0 &&
      shared.queued === 0 &&
      !
      shared.timedOut &&
      !
      shared.aborted &&
      programAgent !== undefined &&
      programAgent.calls > 0 &&
      programAgent.bytes > 0 &&
      programAgent.running === 0 &&
      programAgent.calls === shared.calls &&
      JSON.stringify(nodeKeys) === JSON.stringify(['sem-a', 'sem-b']) &&
      Object.values(shared.nodes).every((row) => row.calls > 0 && row.bytes > 0) &&
      nodeCallSum === shared.calls &&
      serviceRows.length >= 3 &&
      serviceRows.every(([, row]) => row.calls > 0) &&
      serviceRows.some(([, row]) => row.bytes > 0) &&
      serviceCallSum === shared.calls &&
      !
      maxCalls.first.isError &&
      programComplete(maxCalls.first) &&
      !
      maxCalls.second.isError &&
      programComplete(maxCalls.second) &&
      
      maxCalls.third.isError &&
      errorOf(maxCalls.third)?.['code'] === 'overloaded' &&
      reasonOf(maxCalls.third) === 'calls' &&
      maxCalls.snapshot.maxCalls === 2 &&
      maxCalls.snapshot.calls === 2 &&
      maxCalls.snapshot.completed === 2 &&
      maxCalls.snapshot.rejected === 1 &&
      maxCalls.snapshot.agents['program']?.calls === 2 &&
      maxCalls.snapshot.nodes['sem-a']?.calls === 2 &&
      !
      bytes.first.isError &&
      programLimit(bytes.first, 'total_bytes') &&
      typeof recordOf(bytes.first.value)?.['version'] === 'string' &&
      
      bytes.second.isError &&
      errorOf(bytes.second)?.['code'] === 'overloaded' &&
      reasonOf(bytes.second) === 'bytes' &&
      
      bytes.write.isError &&
      errorOf(bytes.write)?.['code'] === 'precondition_failed' &&
      (reasonOf(bytes.write) === 'not_observed' || reasonOf(bytes.write) === 'stale_version') &&
      
      bytes.ordinaryWrite.isError &&
      errorOf(bytes.ordinaryWrite)?.['code'] === 'precondition_failed' &&
      reasonOf(bytes.ordinaryWrite) === 'not_observed' &&
      bytes.diskAfterWrite === programFilesFor('alpha')[BUDGET_FRESH.bytes] &&
      bytes.snapshot.maxBytes === 4 &&
      bytes.snapshot.calls === 1 &&
      bytes.snapshot.completed === 1 &&
      bytes.snapshot.rejected === 1 &&
      bytes.snapshot.bytes > bytes.snapshot.maxBytes,
    `shared ProgramBudget records nonzero real calls/bytes for agent, both nodes and services, and separate call/byte ceilings deny before dispatch: ${JSON.stringify(
      {
        shared: {
          calls: shared.calls,
          completed: shared.completed,
          bytes: shared.bytes,
          agent: programAgent,
          nodes: shared.nodes,
          serviceCount: serviceRows.length,
          max: { calls: shared.maxCalls, bytes: shared.maxBytes },
        },
        maxCalls: {
          third: maxCalls.third.value,
          snapshot: {
            calls: maxCalls.snapshot.calls,
            completed: maxCalls.snapshot.completed,
            rejected: maxCalls.snapshot.rejected,
          },
        },
        bytes: {
          first: bytes.first.program,
          second: bytes.second.value,
          write: bytes.write.value,
          ordinaryWrite: bytes.ordinaryWrite.value,
          diskAfterWrite: bytes.diskAfterWrite,
          snapshot: {
            calls: bytes.snapshot.calls,
            completed: bytes.snapshot.completed,
            rejected: bytes.snapshot.rejected,
            bytes: bytes.snapshot.bytes,
            maxBytes: bytes.snapshot.maxBytes,
          },
        },
      },
    )}`,
  ])

  const binding = evidence.bindings
  const nodeA = binding.nodeIds['sem-a']
  const nodeB = binding.nodeIds['sem-b']
  const entries = binding.entries
  const programEntries = entries.filter((entry) => entry.agent === 'program')
  const boundNodes = [...new Set(programEntries.map((entry) => entry.node))].toSorted()
  const methods = new Set(programEntries.map((entry) => entry.method))
  checks.push([
    entries.length > 0 &&
      typeof nodeA === 'string' &&
      nodeA.length > 0 &&
      typeof nodeB === 'string' &&
      nodeB.length > 0 &&
      nodeA !== nodeB &&
      entries.every(
        (entry) =>
          (entry.node === 'sem-a' && entry.binding.node_id === nodeA) ||
          (entry.node === 'sem-b' && entry.binding.node_id === nodeB),
      ) &&
      entries.every(
        (entry) =>
          typeof entry.binding.workspace === 'string' &&
          entry.binding.workspace.length > 0 &&
          typeof entry.binding.registration === 'string' &&
          entry.binding.registration.length > 0,
      ) &&
      programEntries.length > 0 &&
      JSON.stringify(boundNodes) === JSON.stringify(['sem-a', 'sem-b']) &&
      methods.has('fs.read') &&
      methods.has('mcp.call') &&
      methods.has('lsp.diagnostics') &&
      methods.has('shell.run'),
    `the semantic harness forwards requestOptions.binding through the real Sigil hub for both bound nodes and workspace registrations: ${JSON.stringify(
      {
        entries: entries.length,
        programEntries: programEntries.length,
        nodes: boundNodes,
        nodeIds: binding.nodeIds,
        methods: [...methods].toSorted(),
      },
    )}`,
  ])

  return checks
}
