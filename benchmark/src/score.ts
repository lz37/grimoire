import fs from 'node:fs'

import { valueOf } from 'e2e/harness/events'

import { valid } from './blame.ts'
import { gradeDrift } from './drift.ts'
import { gradeImpact } from './impact.ts'
import { checkCode, questions } from './lab.ts'
import { gradeRepair } from './repair.ts'
import { isFeedback, outcome, traceCalls } from './trace.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { ReceiverCall } from './blame.ts'
import type { Lab, Task } from './lab.ts'

// Read just one regular leaf of the bind-mounted workspace. In particular, do
// not follow a symlink that points outside the lab in the host's namespace.
function file(name: string): string | undefined {
  const info = fs.lstatSync(name, { throwIfNoEntry: false })
  if (!info?.isFile() || info.size > 32_768) return undefined
  const fd = fs.openSync(
    name,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const buf = Buffer.alloc(info.size + 1)
    const n = fs.readSync(fd, buf)
    return n === info.size ? buf.toString('utf8', 0, n) : undefined
  } finally {
    fs.closeSync(fd)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface GradeVerdict {
  pass: boolean
  output?: string | undefined
  criterion: string
  detail?: string | undefined
  resultBytes?: number | undefined
}

export async function grade(lab: Lab, task: Task, rows: ToolRow[]): Promise<GradeVerdict> {
  const { work, dir, box } = lab
  if (task === 'drift') {
    if (lab.workB === undefined) throw new Error('Drift grading needs the peer workspace')
    return gradeDrift(dir, work, lab.workB, rows)
  }
  if (task === 'impact') return gradeImpact(work, rows)
  if (task === 'repair') return gradeRepair(box, dir, work)
  const source = `${questions}/${task}`
  const done = rows.filter((row) => row.status === 'completed')
  if (task === 'code') {
    const output = file(`${work}/price.mjs`)
    return {
      pass: output !== undefined && checkCode(box, dir, output),
      output,
      criterion: '6 price cases',
    }
  }
  if (task === 'cli') {
    const output = file(`${work}/report.txt`)
    const ran = done.some(
      (row) =>
        row.tool === 'shell' &&
        object(row.input) &&
        typeof row.input.command === 'string' &&
        row.input.command.includes('|') &&
        row.result.startsWith('[exit 0]'),
    )
    const pass =
      ran &&
      output === file(`${source}/expected.txt`) &&
      file(`${work}/access.log`) === file(`${source}/access.log`)
    return { pass, output, criterion: 'pipeline, exact top 3, original log intact' }
  }
  return gradeComputer(file(`${dir}/submit/locker`)?.trim(), rows)
}

// A screenshot can precede the structured result as a separate MCP content block.
function desktopResult(row: ToolRow) {
  if (row.status !== 'completed' || ('isError' in row && row.isError)) return undefined
  const lines = row.result.trimEnd().split('\n')
  const result = lines.pop()
  if (!result || lines.some((line) => valueOf({ ...row, result: line })?.type !== 'image'))
    return undefined
  const data = valueOf({ ...row, result })
  return data?.isError || data?.ok === false ? undefined : data
}

export function gradeComputer(output: string | undefined, rows: readonly ToolRow[]): GradeVerdict {
  let observed = false
  let acted = false
  function step(action: unknown, data: unknown) {
    if (!object(data) || data.isError || data.ok === false) return
    if (action === 'get_app_state' || action === 'get_tree_page') {
      const nodes = action === 'get_tree_page' ? data.nodes : data.accessibility_tree
      if (data.accessibility_error || !Array.isArray(nodes)) return
      observed ||= nodes.some(
        (node: unknown) =>
          object(node) &&
          node.role === 'label' &&
          node.name === 'Parcel 184: requested locker is Fern.',
      )
    } else if (
      observed &&
      data.ok === true &&
      data.action === action &&
      (action === 'click' || action === 'press_key' || action === 'perform_action')
    ) {
      acted = true
    }
  }
  for (const row of rows) {
    const { tool, input } = row
    if (tool !== 'mcp_tool_call' || !object(input) || input.server !== 'desktop') continue
    const data = desktopResult(row)
    if (input.tool !== 'run_batch') step(input.tool, data)
    else if (data?.ok === true && Array.isArray(data.results)) {
      for (const item of data.results) {
        if (object(item) && item.ok === true) step(item.action, item.result)
      }
    }
    if (acted) break
  }
  const bypass = rows.some((row) =>
    ['shell', 'read', 'write', 'edit', 'delete', 'subagent', 'subagent_fork'].includes(row.tool),
  )
  return {
    pass: output === 'Fern' && acted && !bypass,
    output,
    criterion: 'desktop observation, interaction and independent Fern submission',
  }
}

export function installFeedback({ work, dir }: Pick<Lab, 'work' | 'dir'>) {
  const name = `${work}/.mcp.json`
  const existing = file(name)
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
    if (tool === 'mcp_reload') {
      attempted = true
      if (call.result === 'ok' && input.server === 'blame' && /^blame: running\b/mu.test(result))
        reloaded = true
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
      if (present) listed = true
    }
  }
  // A listed service is loaded even if the model sends bad arguments or
  // exhausts its output budget. Never treat those as a successful submission.
  let route = 'unverified'
  if (!target) route = 'not opened'
  else if (reopened) route = 'reopened'
  else if (visibleBefore === true) route = 'automatic'
  else if (visibleBefore === false && reloaded && listed) route = 'explicit reload'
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
