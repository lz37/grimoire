import { posix } from 'node:path'

import { terminalFinal, toolOutcomes } from '../harness/events.ts'
import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'

import type { DshEvent, ToolRow } from '../harness/events.ts'
import type { Check } from '../mode/scenario.ts'

export const FULL_EXPECTED_FINAL = 'ALL-COMPLETE'
export const FULL_NOTES_CONTENT = 'hello from the full e2e node\n'
export const FULL_NODE = 'full-node'
export const FULL_WORKSPACE = 'proj'
export const FULL_MCP_SERVER = 'full'
export const FULL_MCP_RESOURCE = 'memo://full'

export interface FullCheckOptions {
  readonly node?: string
  readonly workspace?: string
  readonly root?: string
  readonly mcpServer?: string
  readonly notes?: string
  readonly expectedFinal?: string
}

/** Paired tool outcomes, plus how many failed calls a later retry recovered. */
export interface ToolOutcomeStats {
  readonly total: number
  readonly completed: number
  readonly failed: number
  readonly recovered: number
  readonly unrecovered: readonly string[]
  readonly pending: readonly string[]
}

/** Every tool name the turn called, in order. */
export const toolNames = (events: readonly DshEvent[]): string[] =>
  events
    .filter(
      (event): event is DshEvent & { readonly tool: string } =>
        event.type === 'tool_call' && typeof event.tool === 'string',
    )
    .map((event) => event.tool)

const FAILURE_CODES: Readonly<Record<string, true>> = {
  node_unknown: true,
  node_offline: true,
  node_degraded: true,
  unauthorized: true,
  name_conflict: true,
  ws_unknown: true,
  ws_name_taken: true,
  ws_path_taken: true,
  environment_unsupported: true,
  environment_timeout: true,
  environment_untrusted: true,
  environment_invalid: true,
  target_required: true,
  scope_invalid: true,
  scope_too_broad: true,
  scope_empty: true,
  timeout: true,
  cancelled: true,
  version_mismatch: true,
  bad_frame: true,
  overloaded: true,
  ws_not_started: true,
  path_invalid: true,
  shell_unavailable: true,
  lsp_unavailable: true,
  mcp_unavailable: true,
  mcp_unsupported: true,
  gone: true,
  upstream_error: true,
  precondition_failed: true,
  edit_no_match: true,
  edit_ambiguous: true,
  node_required: true,
  target_denied: true,
  target_invalid: true,
  ws_ambiguous: true,
  result_too_large: true,
}

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const selectorOf = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')
    ? value
    : undefined

const selectorEquals = (value: unknown, expected: readonly string[]): boolean => {
  const selector = selectorOf(value)
  return (
    selector !== undefined &&
    selector.length === expected.length &&
    selector.every((entry, index) => entry === expected[index])
  )
}

const isRawInput = (input: Record<string, unknown>): boolean =>
  selectorOf(input.selector)?.includes('raw') === true

/** Coded failures are values in Arcanist; dsh still reports their status completed. */
function isCodedFailure(result: string): boolean {
  const match = /^([a-z][a-z0-9_]*):\s/u.exec(result)
  return match !== null && Object.hasOwn(FAILURE_CODES, match[1])
}

const isSuccess = (row: ToolRow): boolean => {
  if (row.status !== 'completed' || isCodedFailure(row.result)) return false
  if (row.tool !== 'shell' || recordOf(row.input).run_in_background === true) return true
  return row.result.startsWith('[exit 0]')
}

interface ParsedLine {
  readonly number?: number
  text: string
}

const isNextNote = (line: string): boolean => /^next: [a-z_]+\s*\{/u.test(line)

/** Parse rendered lines according to the selector; raw pages have no numbering. */
function parseDocument(result: string, raw: boolean): ParsedLine[] {
  const lines: ParsedLine[] = []
  for (const line of result.split('\n')) {
    if (!raw) {
      const match = /^(\d+):(.*)$/u.exec(line)
      if (match !== null) {
        lines.push({ number: Number(match[1]), text: match[2] })
        continue
      }
    } else {
      if (isNextNote(line)) continue
      if (!line.startsWith('\u21b3')) {
        lines.push({ text: line })
        continue
      }
    }
    if (line.startsWith('\u21b3') && lines.length > 0) {
      lines[lines.length - 1].text += line.slice(1)
    }
  }
  return lines
}

const markdownCells = (line: string): string[] | undefined => {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined
  return trimmed
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim())
}

/** Lines a written body holds, normalized like the shared file reader. */
function contentLines(content: string): string[] {
  if (content.length === 0) return []
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

const sameContentLines = (content: string, expected: readonly string[]): boolean => {
  const lines = contentLines(content)
  return lines.length === expected.length && lines.every((line, index) => line === expected[index])
}

/** Replace literal text without `String.replace` interpreting `$` patterns. */
function replaceLiteral(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string | undefined {
  if (oldString.length === 0) return undefined
  let count = 0
  let offset = 0
  for (;;) {
    const found = content.indexOf(oldString, offset)
    if (found < 0) break
    count += 1
    if (!replaceAll && count > 1) return undefined
    offset = found + oldString.length
  }
  if (count === 0) return undefined
  if (replaceAll) return content.split(oldString).join(newString)
  const found = content.indexOf(oldString)
  return `${content.slice(0, found)}${newString}${content.slice(found + oldString.length)}`
}

const normalizePath = (value: unknown): string | undefined => {
  const path = stringOf(value)
  if (path === undefined || path.length === 0) return undefined
  return posix.normalize(path)
}

const isRelativePath = (value: unknown): boolean => {
  const path = normalizePath(value)
  if (path === undefined) return false
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(path)) return false
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)
}

/** Omitted workspace path/workdir means the workspace root (`.`). */
const isRelativeOrDefault = (value: unknown): boolean =>
  value === undefined || isRelativePath(value)

interface FullRow {
  readonly row: ToolRow
  readonly index: number
  readonly input: Record<string, unknown>
  readonly target: string | undefined
}

/** Attach each call's effective target, following successful default-target switches. */
function contextsOf(rows: readonly ToolRow[]): FullRow[] {
  const contexts: FullRow[] = []
  let defaultTarget: string | undefined
  for (const [index, row] of rows.entries()) {
    const input = recordOf(row.input)
    const explicit = stringOf(input.target)
    contexts.push({ row, index, input, target: explicit ?? defaultTarget })
    if (!isSuccess(row) || row.tool !== 'set_default_target') continue
    if (explicit === undefined) {
      if (row.result.trim() === 'default target cleared') defaultTarget = undefined
    } else if (row.result.includes(`default target: ${explicit}`)) {
      defaultTarget = explicit
    }
  }
  return contexts
}

const rawLines = (context: FullRow): ParsedLine[] =>
  parseDocument(context.row.result, isRawInput(context.input))

const tableRows = (context: FullRow): string[][] => {
  const rows: string[][] = []
  for (const line of rawLines(context)) {
    const cells = markdownCells(line.text)
    if (cells !== undefined) rows.push(cells)
  }
  return rows
}

/** Whether a read page carries the whole body a write supplied, raw or numbered. */
function matchesBody(context: FullRow, content: string): boolean {
  if (context.row.result.split('\n').some(isNextNote)) return false
  const raw = isRawInput(context.input)
  const actual = parseDocument(context.row.result, raw)
  const expected = contentLines(content)
  return (
    actual.length === expected.length &&
    actual.every(
      (line, index) => (raw || line.number === index + 1) && line.text === expected[index],
    )
  )
}

function pathKey(
  value: unknown,
  target: string | undefined,
  wsTarget: string,
  root: string | undefined,
): string {
  const path = normalizePath(value)
  if (path === undefined) return ''
  if (target !== wsTarget || root === undefined) return path
  const base = normalizePath(root) ?? root
  if (path === base) return '.'
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path
}

/** A retry recovers only the same tool, operation identity, and effective target. */
function operationKey(context: FullRow, wsTarget: string, root: string | undefined): string {
  const {
    row: { tool },
    input,
    target,
  } = context
  const prefix = `${tool}|${target ?? ''}`
  const path = pathKey(input.path, target, wsTarget, root)
  switch (tool) {
    case 'read':
    case 'write':
    case 'edit':
    case 'delete':
    case 'ws_open':
      return `${prefix}|${path}`
    case 'glob':
    case 'grep':
      return JSON.stringify([tool, target, path, input.pattern])
    case 'shell':
      return `${prefix}|${input.run_in_background === true ? 'background' : 'foreground'}|${stringOf(input.command) ?? ''}`
    case 'job_kill':
      return `${prefix}|${stringOf(input.id) ?? ''}`
    case 'job_ls': {
      const targets = selectorOf(input.targets)
      return `job_ls|${targets === undefined ? '*' : [...targets].toSorted().join(',')}`
    }
    case 'mcp_ls':
      return `${prefix}|${stringOf(input.server) ?? ''}`
    case 'mcp_res':
      return `${prefix}|${stringOf(input.server) ?? ''}|${stringOf(input.uri) ?? ''}`
    case 'mcp_tool_describe':
    case 'mcp_tool_call':
      return `${prefix}|${stringOf(input.server) ?? ''}|${stringOf(input.tool) ?? ''}`
    case 'set_default_target':
      return `set_default_target|${stringOf(input.target) ?? ''}`
    default:
      // Without a tool-specific retry rule a different operation is not proof
      // of recovery, even if the tool name and effective target match.
      return JSON.stringify([tool, target, input])
  }
}

function summarizeRows(
  contexts: readonly FullRow[],
  wsTarget: string,
  root: string | undefined,
): ToolOutcomeStats {
  let completed = 0
  const failed: FullRow[] = []
  const pending: string[] = []
  for (const context of contexts) {
    if (context.row.status === 'pending') pending.push(context.row.callId)
    else if (isSuccess(context.row)) completed += 1
    else failed.push(context)
  }
  let recovered = 0
  const unrecovered: string[] = []
  for (const context of failed) {
    const key = operationKey(context, wsTarget, root)
    const retried = contexts.some(
      (next) =>
        next.index > context.index &&
        isSuccess(next.row) &&
        operationKey(next, wsTarget, root) === key,
    )
    if (retried) recovered += 1
    else unrecovered.push(`${context.row.callId}:${context.row.tool}`)
  }
  return {
    total: contexts.length,
    completed,
    failed: failed.length,
    recovered,
    unrecovered,
    pending,
  }
}

function resolveOptions(options: FullCheckOptions) {
  const node = options.node ?? FULL_NODE
  const workspace = options.workspace ?? FULL_WORKSPACE
  return {
    node,
    workspace,
    root: options.root,
    nodeTarget: `node:${node}`,
    wsTarget: `ws:${workspace}`,
  }
}

/** Paired failure and recovery statistics for one run's event stream. */
export function toolOutcomeStats(
  events: readonly DshEvent[],
  options: FullCheckOptions = {},
): ToolOutcomeStats {
  const { wsTarget, root } = resolveOptions(options)
  return summarizeRows(contextsOf(toolOutcomes(events)), wsTarget, root)
}

interface McpContinuation {
  readonly target: string
  readonly server: string
  readonly selector: readonly string[]
}

function nextCallParams(result: string, tool: string): Record<string, unknown> | undefined {
  const prefix = `next: ${tool} { `
  const line = result.split('\n').find((entry) => entry.startsWith(prefix))
  if (line === undefined || !line.endsWith(' }')) return undefined
  const params: Record<string, unknown> = {}
  for (const match of line
    .slice(prefix.length, -2)
    .matchAll(/([a-z_]+):\s*(\[[^\]\n]*\]|"(?:\\.|[^"\\])*")/gu)) {
    try {
      const value: unknown = JSON.parse(match[2])
      params[match[1]] = value
    } catch {
      return undefined
    }
  }
  return params
}

/** Parse the copyable `next: mcp_ls { ... }` continuation from a catalog page. */
function mcpListContinuation(result: string): McpContinuation | undefined {
  const params = nextCallParams(result, 'mcp_ls')
  if (params === undefined) return undefined
  const target = stringOf(params['target'])
  const server = stringOf(params['server'])
  const selector = selectorOf(params['selector'])
  if (target === undefined || server === undefined || selector === undefined) return undefined
  return { target, server, selector }
}

const isSeqCommand = (command: string): boolean => /\bseq\b[^\n]*\b1\b[^\n]*\b5000\b/u.test(command)

function isSeqTail(context: FullRow): boolean {
  const entries = parseDocument(context.row.result, false)
  return (
    entries.length === 20 &&
    entries.every(
      (entry, index) => entry.number === 4981 + index && entry.text === String(4981 + index),
    )
  )
}

interface ListedJob {
  readonly status: string
  readonly exit: string
}

function jobFromRows(
  rows: Iterable<string>,
  id: string,
  targets: readonly string[],
): ListedJob | undefined {
  for (const text of rows) {
    const cells = markdownCells(text)
    if (
      cells === undefined ||
      cells.length < 10 ||
      !targets.includes(cells[0]) ||
      cells[1] !== id ||
      !isSeqCommand(cells[4])
    ) {
      continue
    }
    return { status: cells[2], exit: cells[9] }
  }
  return undefined
}

interface JobListingEvidence {
  readonly context: FullRow
  readonly job: ListedJob
}

/** Join matching job_ls continuation pages before validating a folded row. */
function jobListingFromPages(
  contexts: readonly FullRow[],
  start: FullRow,
  id: string,
  targets: readonly string[],
): JobListingEvidence | undefined {
  let page: FullRow | undefined = start
  const rows = new Map<number, string>()
  let open: number | undefined
  while (page !== undefined) {
    if (isRawInput(page.input)) {
      const job = jobFromRows(
        rawLines(page).map((line) => line.text),
        id,
        targets,
      )
      if (job !== undefined) return { context: page, job }
    } else {
      for (const line of page.row.result.split('\n')) {
        if (isNextNote(line)) continue
        const match = /^(\d+):(.*)$/u.exec(line)
        if (match !== null) {
          open = Number(match[1])
          rows.set(open, match[2])
          continue
        }
        if (line.startsWith('\u21b3') && open !== undefined) {
          rows.set(open, (rows.get(open) ?? '') + line.slice(1))
        }
      }
      const job = jobFromRows(rows.values(), id, targets)
      if (job !== undefined) return { context: page, job }
    }
    const next = nextCallParams(page.row.result, 'job_ls')
    if (next === undefined) break
    const nextSelector = selectorOf(next['selector'])
    const rawTargets = next['targets']
    const nextTargets = rawTargets === undefined ? undefined : selectorOf(rawTargets)
    if (nextSelector === undefined || (rawTargets !== undefined && nextTargets === undefined)) break
    const from: number = page.index
    page = contexts.find(
      (context) =>
        context.index > from &&
        isSuccess(context.row) &&
        context.row.tool === 'job_ls' &&
        (nextTargets === undefined
          ? context.input.targets === undefined
          : selectorEquals(context.input.targets, nextTargets)) &&
        selectorEquals(context.input.selector, nextSelector),
    )
  }
  return undefined
}

const validListedJob = (job: ListedJob): boolean =>
  (job.status === 'completed' && job.exit === '0') ||
  ((job.status === 'running' || job.status === 'stopping') && job.exit === '')

function jobKillReceipt(result: string, id: string, listedStatus: string): boolean {
  const body = result.trim()
  if (/(?:exit code|exit)\s+[1-9]\d*/u.test(body)) return false
  const already = body.startsWith(`${id} had already finished; nothing was signalled`)
  if (listedStatus === 'completed') return already
  return already || body.startsWith(`cancellation requested for ${id}`)
}

function findCycleChain(
  contexts: readonly FullRow[],
  wsTarget: string,
  nodeTarget: string,
  root: string | undefined,
) {
  const absolute = root === undefined ? undefined : posix.join(root, 'cycle.txt')
  const mutations = contexts.filter((context) => {
    if (!isSuccess(context.row)) return false
    const path = normalizePath(context.input.path)
    // Absolute writes through the owning node invalidate the same local file,
    // but cannot satisfy the requested workspace write/edit sequence.
    const sameFile =
      (context.target === wsTarget && path === 'cycle.txt') ||
      (absolute !== undefined && context.target === nodeTarget && path === absolute)
    if (!sameFile) return false
    const result = context.row.result
    if (context.row.tool === 'write') return /^wrote\b.*cycle\.txt\b/u.test(result)
    if (context.row.tool === 'edit') {
      return /^edited\b.*cycle\.txt \(\d+ replacements\)/u.test(result)
    }
    return context.row.tool === 'delete' && /^deleted\b.*cycle\.txt\b/u.test(result)
  })
  const reads = contexts.filter(
    (context) =>
      isSuccess(context.row) &&
      context.row.tool === 'read' &&
      context.target === wsTarget &&
      normalizePath(context.input.path) === 'cycle.txt',
  )
  let write: FullRow | undefined
  let state: string | undefined
  let best: { write?: FullRow; edit?: FullRow; read?: FullRow } = {}
  for (const mutation of mutations) {
    if (mutation.row.tool !== 'edit' || mutation.target !== wsTarget) {
      const content =
        mutation.target === wsTarget && mutation.row.tool === 'write'
          ? stringOf(mutation.input.content)
          : undefined
      state = content !== undefined && sameContentLines(content, ['alpha']) ? content : undefined
      write = state === undefined ? undefined : mutation
      best = write ? { write } : {}
      continue
    }
    if (write === undefined || state === undefined) continue
    const oldString = stringOf(mutation.input.old_string)
    const newString = stringOf(mutation.input.new_string)
    state =
      oldString === undefined || newString === undefined
        ? undefined
        : replaceLiteral(state, oldString, newString, mutation.input.replace_all === true)
    if (state === undefined) {
      write = undefined
      best = {}
      continue
    }
    if (!sameContentLines(state, ['beta'])) continue
    best.edit = mutation
    const edited = state
    const nextMutation = mutations.find((candidate) => candidate.index > mutation.index)
    const read = reads.find(
      (candidate) =>
        candidate.index > mutation.index &&
        (nextMutation === undefined || candidate.index < nextMutation.index) &&
        matchesBody(candidate, edited),
    )
    if (read !== undefined) return { write, edit: mutation, read }
  }
  return best
}

interface JobChain {
  readonly start?: FullRow
  readonly id?: string
  readonly path?: string
  readonly resultRead?: FullRow
  readonly jobList?: FullRow
  readonly jobKill?: FullRow
}

function findJobChain(
  contexts: readonly FullRow[],
  wsTarget: string,
  nodeTarget: string,
): JobChain {
  const taskTargets = [wsTarget, nodeTarget]
  const starts = contexts.flatMap((context) => {
    const command = stringOf(context.input.command)
    if (
      !isSuccess(context.row) ||
      context.row.tool !== 'shell' ||
      context.target !== wsTarget ||
      context.input.run_in_background !== true ||
      !isRelativeOrDefault(context.input.workdir) ||
      command === undefined ||
      !isSeqCommand(command)
    ) {
      return []
    }
    const id = /^started (\S+) \(/mu.exec(context.row.result)?.[1]
    if (id === undefined) return []
    const hint = parseResultReadHint(context.row.result)
    if (
      hint === undefined ||
      !isResultPath(hint.path) ||
      hint.path === id ||
      !selectorEquals(hint.selector, ['-200'])
    ) {
      return []
    }
    return [{ row: context, id, path: hint.path }]
  })
  if (starts.length === 0) return {}
  let best: JobChain = {}
  let bestRank = 0
  const keep = (chain: JobChain, rank: number): void => {
    if (rank <= bestRank) return
    best = chain
    bestRank = rank
  }
  for (const start of starts) {
    const base: JobChain = { start: start.row, id: start.id, path: start.path }
    keep(base, 1)
    const reads = contexts.filter(
      (context) =>
        context.index > start.row.index &&
        isSuccess(context.row) &&
        context.row.tool === 'read' &&
        context.target === 'result' &&
        stringOf(context.input.path) === start.path &&
        selectorEquals(context.input.selector, ['-20']) &&
        isSeqTail(context),
    )
    for (const resultRead of reads) {
      const withRead: JobChain = { ...base, resultRead }
      keep(withRead, 2)
      const pages = contexts.filter((context) => {
        if (
          context.index <= resultRead.index ||
          !isSuccess(context.row) ||
          context.row.tool !== 'job_ls'
        ) {
          return false
        }
        if (context.input.targets === undefined) return true
        const explicit = selectorOf(context.input.targets)
        return explicit !== undefined && explicit.every((target) => taskTargets.includes(target))
      })
      for (const page of pages) {
        const evidence = jobListingFromPages(contexts, page, start.id, taskTargets)
        if (evidence === undefined || !validListedJob(evidence.job)) continue
        const withList: JobChain = { ...withRead, jobList: evidence.context }
        keep(withList, 3)
        const jobKill = contexts.find(
          (context) =>
            context.index > evidence.context.index &&
            isSuccess(context.row) &&
            context.row.tool === 'job_kill' &&
            taskTargets.includes(context.target ?? '') &&
            stringOf(context.input.id) === start.id &&
            jobKillReceipt(context.row.result, start.id, evidence.job.status),
        )
        if (jobKill !== undefined) return { ...withList, jobKill }
      }
    }
  }
  return best
}

/**
 * What the real-model run has to prove: every checklist step produced the
 * expected effect through a successful call. Coded failures are failures even
 * when dsh reports `completed`; failed calls recover only through a matching
 * retry of the same operation and target.
 */
export function fullChecks(
  code: number,
  events: readonly DshEvent[],
  options: FullCheckOptions = {},
): Check[] {
  const { node, workspace, root, nodeTarget, wsTarget } = resolveOptions(options)
  const server = options.mcpServer ?? FULL_MCP_SERVER
  const notes = options.notes ?? FULL_NOTES_CONTENT
  const expectedFinal = options.expectedFinal ?? FULL_EXPECTED_FINAL
  const rows = toolOutcomes(events)
  const contexts = contextsOf(rows)
  const stats = summarizeRows(contexts, wsTarget, root)
  const completed = (tool: string): FullRow[] =>
    contexts.filter((context) => context.row.tool === tool && isSuccess(context.row))
  const finalEvent = terminalFinal(events)
  const finalBody = stringOf(finalEvent?.text)

  const nodeList = completed('node_ls').find((context) =>
    tableRows(context).some((cells) => cells.includes(node) && cells.includes('online')),
  )
  const wsOpen = completed('ws_open').find((context) => {
    const path = stringOf(context.input.path)
    if (
      stringOf(context.input.target) !== nodeTarget ||
      stringOf(context.input.name) !== workspace ||
      path === undefined ||
      (root === undefined ? !path.startsWith('/') : path !== root)
    ) {
      return false
    }
    return (
      context.row.result.includes(`node=${node} workspace=${workspace}`) &&
      context.row.result.includes(`path=${path}`)
    )
  })
  const setDefault = completed('set_default_target').find(
    (context) =>
      stringOf(context.input.target) === wsTarget &&
      context.row.result.includes(`default target: ${wsTarget}`),
  )
  const notesRead = completed('read').find(
    (context) =>
      context.target === wsTarget &&
      normalizePath(context.input.path) === 'notes.txt' &&
      matchesBody(context, notes),
  )

  const cycle = findCycleChain(contexts, wsTarget, nodeTarget, stringOf(wsOpen?.input.path))

  const globHit = completed('glob').find(
    (context) =>
      context.target === wsTarget &&
      context.input.pattern === '*.txt' &&
      isRelativeOrDefault(context.input.path) &&
      tableRows(context).some(
        (cells) => cells.length >= 2 && cells[0] === 'cycle.txt' && cells[1] === 'file',
      ),
  )
  const grepHit = completed('grep').find((context) => {
    if (
      context.target !== wsTarget ||
      context.input.pattern !== 'beta' ||
      !isRelativeOrDefault(context.input.path)
    ) {
      return false
    }
    const lines = rawLines(context).map((line) => line.text)
    return context.input.mode === 'count'
      ? lines.some((line) => line.trim() === '- cycle.txt: 1')
      : lines.some((line) => /^ {4}cycle\.txt:1: beta\r?$/u.test(line))
  })

  const foreground = completed('shell').find((context) => {
    const command = stringOf(context.input.command)
    return (
      context.target === wsTarget &&
      context.input.run_in_background !== true &&
      isRelativeOrDefault(context.input.workdir) &&
      command !== undefined &&
      command.includes('fg-ok') &&
      context.row.result.startsWith('[exit 0]') &&
      /(?:^|\n)fg-ok(?:\r?\n|$)/u.test(context.row.result)
    )
  })

  const jobChain = findJobChain(contexts, wsTarget, nodeTarget)

  const globalWrites = completed('write').filter(
    (context) =>
      context.input.target === 'global' &&
      context.input.path === 'AGENTS.md' &&
      /^wrote\b.*AGENTS\.md\b/u.test(context.row.result) &&
      typeof context.input.content === 'string' &&
      context.input.content.length > 0,
  )
  const globalReads = completed('read').filter(
    (context) => context.input.target === 'global' && context.input.path === 'AGENTS.md',
  )
  let globalWrite: FullRow | undefined
  let globalRead: FullRow | undefined
  for (const write of globalWrites) {
    globalWrite ??= write
    const content = stringOf(write.input.content) ?? ''
    const read = globalReads.find(
      (candidate) => candidate.index > write.index && matchesBody(candidate, content),
    )
    if (read !== undefined) {
      globalWrite = write
      globalRead = read
      break
    }
  }

  let mcpFirst: FullRow | undefined
  let continuation: McpContinuation | undefined
  for (const context of completed('mcp_ls')) {
    if (
      context.input.target !== wsTarget ||
      context.input.server !== server ||
      !selectorEquals(context.input.selector, ['folded:1-34'])
    ) {
      continue
    }
    const next = mcpListContinuation(context.row.result)
    if (
      next === undefined ||
      next.target !== wsTarget ||
      next.server !== server ||
      !selectorEquals(next.selector, ['folded:35-36'])
    ) {
      continue
    }
    mcpFirst = context
    continuation = next
    break
  }
  let mcpSecond: FullRow | undefined
  if (mcpFirst !== undefined && continuation !== undefined) {
    const first = mcpFirst
    const next = continuation
    mcpSecond = completed('mcp_ls').find(
      (context) =>
        context.index > first.index &&
        context.input.target === next.target &&
        context.input.server === next.server &&
        selectorEquals(context.input.selector, next.selector) &&
        tableRows(context).some(
          (cells) => cells.length >= 2 && cells[0] === next.server && cells[1] === 'tool-34',
        ),
    )
  }
  const second = mcpSecond
  const mcpDescribe =
    second === undefined
      ? undefined
      : completed('mcp_tool_describe').find((context) => {
          if (
            context.index <= second.index ||
            context.target !== wsTarget ||
            context.input.server !== server ||
            context.input.tool !== 'tool-34'
          ) {
            return false
          }
          const lines = rawLines(context).map((line) => line.text)
          return (
            lines.some((line) => line.trim() === '## tool-34') &&
            lines.some((line) => line.includes('type Full_Tool34Args = Record<string, unknown>;'))
          )
        })
  const mcpResource = completed('mcp_res').find((context) => {
    if (
      context.target !== wsTarget ||
      context.input.server !== server ||
      context.input.uri !== FULL_MCP_RESOURCE ||
      !selectorEquals(context.input.selector, ['301-301'])
    ) {
      return false
    }
    const entries = rawLines(context)
    return entries.length === 1 && entries[0].number === 301 && entries[0].text === 'full memo 301'
  })

  const detail = (value: FullRow | undefined, ok: string, missing: string): string =>
    value === undefined ? missing : ok
  const pendingDetail =
    stats.pending.length === 0 ? 'no pending calls' : `pending: ${stats.pending.join(', ')}`
  const recoveryDetail =
    stats.unrecovered.length === 0
      ? `failures: ${stats.failed}, recovered: ${stats.recovered}, unrecovered: 0`
      : `failures: ${stats.failed}, recovered: ${stats.recovered}, unrecovered: ${stats.unrecovered.join(', ')}`

  return [
    [code === 0, `dsh exited ${code}`],
    [finalEvent !== undefined, 'the terminal final event is present'],
    [
      finalBody !== undefined && finalBody.trim() === expectedFinal,
      `final answer is exactly ${expectedFinal}: ${JSON.stringify(finalBody ?? '')}`,
    ],
    [stats.pending.length === 0, `every tool call has a paired result (${pendingDetail})`],
    [stats.unrecovered.length === 0, `paired tool failures (${recoveryDetail})`],
    [
      nodeList !== undefined,
      detail(nodeList, `node_ls saw ${node} online`, `node_ls did not show ${node} online`),
    ],
    [
      wsOpen !== undefined,
      detail(
        wsOpen,
        `ws_open bound ${wsTarget} at ${root ?? 'the expected root'}`,
        `ws_open did not bind ${wsTarget} at ${root ?? 'the expected root'} on ${nodeTarget}`,
      ),
    ],
    [
      setDefault !== undefined,
      detail(
        setDefault,
        `set_default_target selected ${wsTarget}`,
        `set_default_target did not select ${wsTarget}`,
      ),
    ],
    [
      notesRead !== undefined,
      detail(
        notesRead,
        'read returned the preset notes.txt',
        'preset notes.txt was not read correctly',
      ),
    ],
    [
      cycle.write !== undefined,
      detail(cycle.write, 'cycle.txt was written as alpha', 'cycle.txt was not written as alpha'),
    ],
    [
      cycle.edit !== undefined,
      detail(
        cycle.edit,
        'cycle.txt was edited from alpha to beta',
        'cycle.txt was not edited from alpha to beta',
      ),
    ],
    [
      cycle.read !== undefined,
      detail(
        cycle.read,
        'cycle.txt was read back as beta after the edit',
        'cycle.txt was not read back as beta after the edit',
      ),
    ],
    [
      globHit !== undefined,
      detail(globHit, 'glob *.txt hit cycle.txt', 'glob *.txt did not hit cycle.txt'),
    ],
    [
      grepHit !== undefined,
      detail(grepHit, 'grep beta hit cycle.txt', 'grep beta did not hit cycle.txt'),
    ],
    [
      foreground !== undefined,
      detail(
        foreground,
        'foreground shell succeeded with fg-ok',
        'foreground shell did not exit 0 with fg-ok',
      ),
    ],
    [
      jobChain.start !== undefined,
      detail(
        jobChain.start,
        `background shell started ${jobChain.id ?? 'the job'} with the result read hint`,
        'background shell did not start seq 1 5000 with the result read hint',
      ),
    ],
    [
      jobChain.resultRead !== undefined,
      detail(
        jobChain.resultRead,
        `result read followed ${jobChain.id ?? 'the job'} to lines 4981-5000`,
        'result read did not read the returned result path with the exact 4981-5000 tail',
      ),
    ],
    [
      jobChain.jobList !== undefined,
      detail(
        jobChain.jobList,
        `job_ls showed ${jobChain.id ?? 'the job'} under the task target`,
        `job_ls did not show ${jobChain.id ?? 'the job'} as seq 1 5000 under the task target`,
      ),
    ],
    [
      jobChain.jobKill !== undefined,
      detail(
        jobChain.jobKill,
        `job_kill used the same job id ${jobChain.id ?? ''}`,
        'job_kill did not use the same job id after the ordered listing with a truthful receipt',
      ),
    ],
    [
      globalWrite !== undefined && globalRead !== undefined,
      globalWrite !== undefined && globalRead !== undefined
        ? 'global AGENTS.md was written and read back with the same body'
        : 'global AGENTS.md was not written and read back with the same body',
    ],
    [
      mcpFirst !== undefined,
      detail(
        mcpFirst,
        'mcp_ls returned the copyable second-page continuation',
        'mcp_ls did not list folded:1-34 and return the expected continuation',
      ),
    ],
    [
      mcpSecond !== undefined,
      detail(
        mcpSecond,
        'second mcp_ls copied the continuation and reached tool-34',
        'second mcp_ls did not copy the continuation to reach tool-34',
      ),
    ],
    [
      mcpDescribe !== undefined,
      detail(
        mcpDescribe,
        'mcp_tool_describe described tool-34',
        'mcp_tool_describe did not describe tool-34 with its rendered schema',
      ),
    ],
    [
      mcpResource !== undefined,
      detail(
        mcpResource,
        'mcp_res returned line 301 of memo://full',
        'mcp_res did not return line 301 of memo://full',
      ),
    ],
  ]
}
