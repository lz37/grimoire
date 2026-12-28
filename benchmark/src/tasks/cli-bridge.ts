import { semanticDispatchProof } from './dispatch-evidence.ts'
import { expectedReferences, impactChain } from './impact.ts'
import { impactServerProof } from './server-evidence.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { PairedArm } from '../runtime/config.ts'

const bridgeSetupTools: Readonly<Record<string, true>> = {
  ws_open: true,
  ws_ls: true,
  ws_stat: true,
  node_info: true,
  node_ls: true,
  mcp_ls: true,
  mcp_tool_describe: true,
  lsp_ls: true,
  lsp_stat: true,
  lsp_capabilities: true,
  shell: true,
}

// Frozen baseline builds used the pre-cutover spelling; current builds use the
// managed targetcall entry and its equivalent aliases.
const bridgeEntry = /\b(?:targetcall|__targetcall|tgtcl|TARGETCALL_BIN|toolcall|TOOLCALL_BIN)\b/u

/**
 * Admission for the paired CLI bridge arm. Direct setup is allowed, but the
 * LSP and MCP workload itself must arrive through a successful `targetcall`
 * shell command and the fixture servers must have received the authenticated
 * RPCs.
 */
export function cliBridgeChain(
  rows: readonly ToolRow[],
  path: PairedArm,
  observations: string | undefined,
): boolean {
  if (path === 'direct') return impactChain(rows, true, { path: 'direct', observations })
  if (path !== 'bridge' || observations === undefined || rows.length === 0) return false
  const ids = new Set<string>()
  let shell: ToolRow | undefined
  for (const row of rows) {
    if (!row.callId || ids.has(row.callId)) return false
    ids.add(row.callId)
    if (!Object.hasOwn(bridgeSetupTools, row.tool)) return false
    if (row.status !== 'completed') return false
    if (row.tool === 'shell') {
      if (shell) return false
      shell = row
    }
  }
  const opened = rows.some(
    (row) =>
      row.tool === 'ws_open' &&
      /(?:^|\s)node=bench workspace=lab path=\/work(?=\s|$)/u.test(row.result),
  )
  if (!opened || !shell || !/^\[exit 0\](?:\r?\n|$)/u.test(shell.result.trimStart())) return false
  const input = shell.input
  if (!input || typeof input !== 'object' || !('target' in input) || input.target !== 'ws:lab')
    return false
  const command = 'command' in input ? input.command : undefined
  if (
    typeof command !== 'string' ||
    !bridgeEntry.test(command) ||
    !command.includes('lsp') ||
    !command.includes('mcp')
  )
    return false
  const expected = expectedReferences()
  return (
    semanticDispatchProof(observations, 'bridge', expected) &&
    impactServerProof(observations, expected)
  )
}
