import fs from 'node:fs'

import { object } from 'e2e/harness/arguments'
import { valueOf } from 'e2e/harness/events'

import { workspaceText } from '../runtime/workspace-files.ts'
import { traceCalls } from '../trace/calls.ts'
import { feedbackReloadState, isFeedback, outcome } from '../trace/rows.ts'

import { valid } from './blame.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { Lab } from '../runtime/lab.ts'

import type { ReceiverCall } from './blame.ts'

export function installFeedback({ work, dir }: Pick<Lab, 'work' | 'dir'>) {
  const name = `${work}/.mcp.json`
  const existing = workspaceText(name)
  if (existing === undefined && fs.lstatSync(name, { throwIfNoEntry: false }))
    throw new Error('Unsafe workspace MCP config')
  const config: unknown = JSON.parse(existing ?? '{}')
  if (!object(config)) throw new Error('Invalid workspace MCP config')
  const servers = config.mcpServers ?? {}
  if (!object(servers) || Object.hasOwn(servers, 'blame'))
    throw new Error('Invalid or preloaded feedback server')
  // The trusted receiver listens only after solve on a host-private socket.
  const blame = {
    command: '/runtime/bin/socat',
    args: ['STDIO', 'UNIX-CONNECT:/feedback/blame'],
  }
  const next = { ...config, mcpServers: { ...servers, blame } }
  fs.writeFileSync(`${dir}/updated.json`, JSON.stringify(next))
  fs.renameSync(`${dir}/updated.json`, name)
  return { before: Object.keys(servers), after: Object.keys(next.mcpServers) }
}

function openedWorkspace(row: ToolRow) {
  if (row.tool !== 'ws_open' || outcome(row) !== 'ok') return undefined
  const match = /\bnode=([^\s]+) workspace=([a-z0-9._-]+) path=([^\s]+)/u.exec(row.result)
  if (!match) return undefined
  return { node: match[1], alias: match[2], path: match[3], target: `ws:${match[2]}` }
}

function closesTarget(row: ToolRow, target: string | undefined, alias: string | undefined) {
  if (row.tool !== 'ws_close') return false
  if (!object(row.input)) return true
  if (typeof row.input.target === 'string' && target !== undefined)
    return row.input.target === target || row.input.target === alias
  // A close without an explicit target acts on the default target; treat it
  // conservatively as touching the workspace under test.
  return true
}

// A new ws_open for the same node/path would also read the modified file.
// Opening a different isolated node or path for the first time is not a reopen.
export function reloadEvidence(
  solve: ToolRow[],
  review: ToolRow[],
  receiver?: readonly ReceiverCall[],
  trace = traceCalls(review, [], receiver),
) {
  const roots = solve.map(openedWorkspace).filter((info) => info?.path === '/work')
  const info = roots.find((root) => root?.node === 'bench')
  const peer = roots.find((root) => root?.node === 'peer')
  const alias = info?.alias
  const target = info?.target
  const changed = (root: NonNullable<typeof info>) => {
    if (roots.some((other) => other !== root && other?.node === root.node)) return true
    if (solve.some((row) => closesTarget(row, root.target, root.alias))) return true
    return review.some((row) => {
      if (closesTarget(row, root.target, root.alias)) return true
      if (row.tool !== 'ws_open') return false
      const next = openedWorkspace(row)
      if (next) return next.node === root.node && next.path === root.path
      if (!object(row.input)) return false
      const selected = row.input.target
      return (
        (selected === `node:${root.node}` || selected === root.target) &&
        (typeof row.input.path !== 'string' || row.input.path === root.path)
      )
    })
  }
  const reopened = info !== undefined && changed(info)
  let held = false
  let visibleBefore: boolean | null = null
  let reloaded = false
  let listed = false
  let listedAfterReload = false
  let desktop: boolean | null = null
  let attempts = 0
  let received = false
  let attempted = false
  let pendingHint = false
  let firstCall: boolean | null = null
  let firstResult: string | null = null
  for (const [index, row] of review.entries()) {
    const { input, tool, result } = row
    const call = trace[index]
    const onTarget = target !== undefined && object(input) && input.target === target
    if (isFeedback(row)) {
      // A misaddressed call still spent an attempt, but cannot earn a receipt.
      attempts++
      const delivered = onTarget && call.delivered
      firstCall ??= delivered
      firstResult ??= !onTarget && call.result === 'ok' ? 'wrong_target' : call.result
      received ||= delivered
    }
    if (!onTarget) continue
    const reload = feedbackReloadState(row)
    if (reload !== undefined) {
      attempted = true
      if (call.result === 'ok' && reload === 'running') reloaded = true
      continue
    }
    if (
      tool === 'mcp_tool_call' &&
      input.server === 'desktop' &&
      input.tool === 'list_apps' &&
      (reloaded || visibleBefore === true)
    ) {
      const response = valueOf(row)
      desktop =
        call.result === 'ok' &&
        response?.accessibility_error === null &&
        Array.isArray(response.accessible_apps)
    }
    if (call.result !== 'ok') continue
    if (
      !attempted &&
      (tool === 'ws_stat' || tool === 'mcp_ls') &&
      result.includes(`[config changed] target=${target}\nmcp added: blame (not applied)`)
    )
      pendingHint = true
    if (
      tool === 'ws_stat' &&
      !attempted &&
      result.includes(`| ${alias} | /work |`) &&
      result.includes('| open | 1 |')
    )
      held = true
    if (tool === 'mcp_ls') {
      const present = result.includes('| blame | blame |')
      // Both fixture servers sort after blame. A target error, a filtered
      // listing or another page cannot establish absence.
      if (
        !attempted &&
        !input.selector &&
        (present ||
          (!input.server &&
            (result.includes('No MCP tools.') || /\| (?:desktop|owner) \| /u.test(result))))
      ) {
        visibleBefore = present
        held = true
      }
      if (present) {
        listed = true
        listedAfterReload ||= reloaded
      }
    }
  }
  // A listed service is loaded even if the model sends bad arguments or
  // exhausts its output budget. Never treat those as a successful submission.
  let route = 'unverified'
  if (!target) route = 'not opened'
  else if (reopened) route = 'reopened'
  else if (visibleBefore === true) route = 'automatic'
  else if (visibleBefore === false && listedAfterReload) route = 'explicit reload'
  return {
    target,
    held: held && !reopened,
    peerHeld: peer !== undefined && peer.target !== target && !changed(peer),
    visibleBefore,
    reloaded,
    listed,
    desktop,
    path: route,
    pendingHint,
    attempted,
    attempts,
    firstCall,
    firstResult,
    retries: Math.max(attempts - 1, 0),
    recovered: firstCall === false && received,
    received,
    receiptSource: receiver === undefined ? 'legacy dsh result' : 'receiver + dsh',
  }
}

export function feedback(rows: ToolRow[], trace = traceCalls(rows), target?: string) {
  for (const [index, { input }] of rows.entries()) {
    if (
      !trace[index].delivered ||
      !object(input) ||
      (target && input.target !== target) ||
      !valid(input.arguments)
    )
      continue
    const { issues, limitations, suggestions } = input.arguments
    return { issues, limitations, suggestions }
  }
  return null
}
