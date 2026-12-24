import path from 'node:path'

import { object } from 'e2e/harness/arguments'

import type { ToolRow } from 'e2e/harness/events'

const discoveryTools: Readonly<Record<string, true>> = {
  node_ls: true,
  node_info: true,
  ws_ls: true,
  ws_stat: true,
  mcp_ls: true,
}

/** Check outer calls only. The workload is proved by the protected files and dispatch receipts. */
export function codeModeRoute(
  rows: readonly ToolRow[],
  workspaces: ReadonlyMap<string, string>,
  resultFile: string,
  extraDiscovery?: Readonly<Record<string, true>>,
): boolean {
  const ids = new Set<string>()
  const bound = new Set<string>()
  let phase: 'setup' | 'code' | 'verify' = 'setup'
  for (const row of rows) {
    if (
      !row.callId ||
      ids.has(row.callId) ||
      row.status !== 'completed' ||
      ('isError' in row && row.isError === true)
    )
      return false
    ids.add(row.callId)
    const input = object(row.input) ? row.input : undefined
    const target = input?.target
    if (row.tool === 'ws_open') {
      if (typeof target !== 'string') return false
      const name = workspaces.get(target)
      if (
        name === undefined ||
        typeof input?.path !== 'string' ||
        path.posix.normalize(input.path).replace(/\/$/u, '') !== '/work' ||
        (input.name !== undefined && input.name !== name)
      )
        return false
      const workspace = `ws:${name}`
      const receipt = `target=${workspace} node=${target.slice('node:'.length)} workspace=${name} path=/work `
      if (!row.result.startsWith(receipt)) return false
      bound.add(workspace)
    } else if (row.tool === 'code_mode') {
      if (
        phase === 'verify' ||
        bound.size !== workspaces.size ||
        target !== undefined ||
        typeof input?.code !== 'string' ||
        input.code.trim().length === 0
      )
        return false
      phase = 'code'
    } else if (row.tool === 'read') {
      if (
        phase === 'setup' ||
        target !== 'ws:lab' ||
        typeof input?.path !== 'string' ||
        path.posix.normalize(input.path) !== resultFile
      )
        return false
      phase = 'verify'
    } else {
      if (
        !Object.hasOwn(discoveryTools, row.tool) &&
        (extraDiscovery === undefined || !Object.hasOwn(extraDiscovery, row.tool))
      )
        return false
      if (
        target !== undefined &&
        (typeof target !== 'string' || (!bound.has(target) && !workspaces.has(target)))
      )
        return false
    }
  }
  return phase !== 'setup'
}
