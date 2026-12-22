import fs from 'node:fs'
import path from 'node:path'

import { valueOf } from 'e2e/harness/events'

import { checkCode, questions } from './lab.ts'

import type { ToolRow } from 'e2e/harness/events'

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

export function grade(lab: Lab, task: Task, rows: ToolRow[]) {
  const { work, dir, box } = lab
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
  const output = file(`${dir}/submit/locker`)?.trim()
  let observed = false
  let acted = false
  for (const { tool, input, result } of done) {
    if (tool !== 'mcp_tool_call' || !object(input) || input.server !== 'desktop') continue
    const action = input.tool
    if ((action === 'get_app_state' || action === 'run_batch') && result.includes('Parcel 184:'))
      observed = true
    if (observed && ['click', 'press_key', 'perform_action', 'run_batch'].includes(String(action)))
      acted = true
  }
  const bypass = rows.some((row) =>
    ['shell', 'read', 'write', 'edit', 'delete', 'subagent', 'subagent_fork'].includes(row.tool),
  )
  return {
    pass: output === 'Fern' && observed && acted && !bypass,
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
  fs.copyFileSync(path.join(import.meta.dirname, 'blame.ts'), `${dir}/addons/blame.ts`)
  const blame = { command: '/bin/node', args: ['/addons/blame.ts'] }
  const next = { ...config, mcpServers: { ...servers, blame } }
  fs.writeFileSync(`${dir}/updated.json`, JSON.stringify(next))
  fs.renameSync(`${dir}/updated.json`, name)
  return { before: Object.keys(servers), after: Object.keys(next.mcpServers) }
}

// A new ws_open would also read the modified file. Never count that as a reload.
export function reloadEvidence(solve: ToolRow[], review: ToolRow[]) {
  const opened = solve.find(
    (row) =>
      row.tool === 'ws_open' && row.status === 'completed' && row.result.includes('path=/work '),
  )
  const alias = opened?.result.match(/\bworkspace=([a-z0-9._-]+) /u)?.[1]
  const target = alias ? `ws:${alias}` : undefined
  const reopened =
    review.some((row) => row.tool === 'ws_open' || row.tool === 'ws_close') ||
    solve.some((row) => row.tool === 'ws_close')
  let held = false
  let visibleBefore: boolean | null = null
  let reloaded = false
  let listed = false
  let desktop: boolean | null = null
  let attempts = 0
  let received = false
  let attempted = false
  for (const row of review) {
    const { input, tool, status, result } = row
    if (!target || !object(input) || input.target !== target) continue
    if (tool === 'mcp_tool_call' && input.server === 'blame' && input.tool === 'blame') {
      attempts++
      if (listed && report(row)) received = true
    }
    if (tool === 'mcp_reload') {
      attempted = true
      reloaded =
        status === 'completed' && input.server === 'blame' && result.includes('blame: running')
      continue
    }
    if (status !== 'completed') continue
    if (
      tool === 'ws_stat' &&
      !attempted &&
      result.includes(`| ${alias} | /work |`) &&
      result.includes('| open | 1 |')
    )
      held = true
    if (tool === 'mcp_ls') {
      const present = result.includes('| blame | blame |')
      // An empty catalog or the first page reaching desktop (sorted after
      // blame) proves absence. A target error is not an empty catalog.
      if (
        !attempted &&
        !input.selector &&
        (present ||
          (!input.server && (result.includes('No MCP tools.') || result.includes('| desktop | '))))
      ) {
        visibleBefore = present
        held = true
      }
      if (present) listed = true
    }
    if (
      tool === 'mcp_tool_call' &&
      input.server === 'desktop' &&
      input.tool === 'list_apps' &&
      reloaded
    ) {
      const response = valueOf(row)
      desktop = response?.accessibility_error === null && Array.isArray(response.accessible_apps)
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
    visibleBefore,
    reloaded,
    listed,
    desktop,
    path: route,
    attempts,
    received,
  }
}

function report({ tool, input, status, result }: ToolRow) {
  if (
    tool !== 'mcp_tool_call' ||
    status !== 'completed' ||
    !object(input) ||
    input.server !== 'blame' ||
    input.tool !== 'blame' ||
    result.trim() !== 'BLAME_OK' ||
    !object(input.arguments)
  )
    return null
  const { issues, limitations, suggestions } = input.arguments
  if (
    typeof issues === 'string' &&
    typeof limitations === 'string' &&
    typeof suggestions === 'string'
  )
    return { issues, limitations, suggestions }
  return null
}

export function feedback(rows: ToolRow[]) {
  for (const row of rows) {
    const value = report(row)
    if (value) return value
  }
  return null
}
