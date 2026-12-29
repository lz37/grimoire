import { object } from 'e2e/harness/arguments'
import { valueOf } from 'e2e/harness/events'
import { publicTool as catalogTool } from 'e2e/harness/surface'

import { fields } from '../review/blame.ts'

import type { Shape } from 'e2e/harness/arguments'
import type { ToolRow } from 'e2e/harness/events'

const legacyTools: Readonly<Record<string, true>> = {
  result_read: true,
  result_ls: true,
  mcp_reload: true,
  lsp_reload: true,
}

// Keep retired tool names in recorded comparisons, not in the live catalog.
export function toolLabel(tool: string) {
  return Object.hasOwn(legacyTools, tool) ? tool : catalogTool(tool)
}

export type Outcome =
  | 'unknown'
  | 'pending'
  | 'upstream_error'
  | 'refused'
  | 'error'
  | 'isError'
  | 'nonzero_exit'
  | 'ok'

export type ToolDiagnostic =
  | { readonly exitCode: number }
  | { readonly code: 'invalid_arguments'; readonly missing?: readonly string[] }
  | { readonly code: string }

export interface ObservedRow extends ToolRow {
  /** Local evidence stores the decision and shapes, never a second copy of tool data. */
  observation?: {
    outcome: Outcome
    shapes: { input: Shape; arguments: Shape | null }
    validReport: boolean
    operation?: number
    resultBytes: number
    diagnostic?: ToolDiagnostic
  }
  elapsedMs?: number | null
  startedMs?: number | null
  endedMs?: number | null
  isError?: boolean
  ambiguous?: boolean
}

export function outcome(row: ObservedRow): Outcome {
  return row.observation?.outcome ?? classify(row)
}

function classify(row: ObservedRow): Outcome {
  if (row.ambiguous) return 'unknown'
  if (row.status === 'pending') return 'pending'
  const text = row.result.trimStart()
  if (/^upstream_error\b/u.test(text)) return 'upstream_error'
  if (
    /^(?:target_denied|target_required|target_invalid|bad_frame|cancelled|permission_denied|path_invalid):/u.test(
      text,
    )
  )
    return 'refused'
  if (/^(?:timeout|mcp_unavailable|node_offline|connection_closed):/u.test(text)) return 'error'
  if (row.isError || (text.startsWith('{') && valueOf(row)?.isError === true)) return 'isError'
  if (row.status !== 'completed') return 'error'
  if (row.tool === 'shell' && /^\[exit (?!0\])[-+]?\d+\]/u.test(text)) return 'nonzero_exit'
  return 'ok'
}

const codes: Readonly<Record<string, true>> = {
  bad_frame: true,
  cancelled: true,
  connection_closed: true,
  edit_ambiguous: true,
  edit_no_match: true,
  gone: true,
  lsp_unavailable: true,
  mcp_unavailable: true,
  node_offline: true,
  node_unknown: true,
  overloaded: true,
  path_invalid: true,
  permission_denied: true,
  precondition_failed: true,
  result_too_large: true,
  shell_unavailable: true,
  target_denied: true,
  target_invalid: true,
  target_required: true,
  timeout: true,
  upstream_error: true,
  ws_unknown: true,
}

// One shared vocabulary keeps redaction and failure classification from
// disagreeing about which argument names are public contract fields.
const publicFieldNames = [
  ...fields,
  'target',
  'server',
  'tool',
  'component',
  'request',
  'decision',
  'retry_after_ms',
  'arguments',
  'timeout',
  'timeout_ms',
  'name',
  'path',
  'selector',
  'line',
  'column',
  'include_declaration',
  'text',
  'content',
  'command',
  'workdir',
  'description',
  'shell',
  'run_in_background',
  'wait_ms',
  'reason',
  'old_string',
  'new_string',
  'pattern',
  'query',
  'symbol',
  'uri',
  'payload',
  'mode',
  'jobs',
  'subagents',
  'targets',
  'allow',
  'deny',
  'default_target',
  'permissions',
  'prompt',
  'apply',
  'replace_all',
  'recursive',
  'new_name',
]
export const PUBLIC_FIELDS: Readonly<Record<string, true>> = Object.fromEntries(
  publicFieldNames.map((name) => [name, true]),
)

// Do not copy an error string or infer missing fields from an argument shape alone.
export function toolDiagnostic(row: ToolRow): ToolDiagnostic | undefined {
  const text = row.result.trimStart()
  if (row.tool === 'shell') {
    const header = /^\[exit ([-+]?\d+)\](?:\r?\n|$)/u.exec(text)
    if (header) {
      const exitCode = Number(header[1])
      return exitCode !== 0 && Number.isSafeInteger(exitCode) ? { exitCode } : undefined
    }
  }
  const prefix = 'Error: invalid arguments: '
  if (row.status === 'error' && text.startsWith(prefix)) {
    const missing: string[] = []
    for (const part of text.slice(prefix.length).split('; ')) {
      const key = /^missing required property "([a-z_]+)"$/u.exec(part)?.[1]
      if (key && Object.hasOwn(PUBLIC_FIELDS, key) && !missing.includes(key)) missing.push(key)
    }
    return { code: 'invalid_arguments', ...(missing.length ? { missing } : {}) }
  }
  const code = /^([a-z_]+):/u.exec(text)?.[1]
  return code && Object.hasOwn(codes, code) ? { code } : undefined
}

export function isFeedback(row: ToolRow) {
  return (
    row.tool === 'mcp_tool_call' &&
    object(row.input) &&
    row.input.server === 'blame' &&
    row.input.tool === 'blame'
  )
}

/** Inspect a recorded MCP reload. Only the exact feedback-server route proves the targeted restart. */
export function feedbackReloadState({
  tool,
  input,
  result,
}: ToolRow): 'attempted' | 'running' | undefined {
  const legacy = tool === 'mcp_reload' // Historical artifact replay only.
  if ((!legacy && tool !== 'reload') || !object(input)) return undefined
  const { component, server } = input
  if (!legacy && component !== undefined && component !== 'all' && component !== 'mcp') {
    return undefined
  }
  if (server !== 'blame' || (!legacy && component !== 'mcp')) return 'attempted'
  return /^blame: running\r?$/mu.test(result) ? 'running' : 'attempted'
}

export function feedbackReceipt(row: ToolRow) {
  if (!isFeedback(row)) return undefined
  // An upstream rejection can repeat the same message in structured details.
  const ids = new Set(
    Array.from(row.result.matchAll(/\breceipt=([\da-f-]{36})\b/gu), (match) => match[1]),
  )
  return ids.size === 1 ? ids.values().next().value : undefined
}

export function confirmedFailure(result: string) {
  return result !== 'ok' && result !== 'pending' && result !== 'unknown'
}

function canonicalArgs(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalArgs).join(',')}]`
  if (object(value))
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalArgs(value[key])}`)
      .join(',')}}`
  return JSON.stringify(value)
}

const noDefaultTarget: Readonly<Record<string, true>> = {
  set_default_target: true,
  get_default_target: true,
  ws_ls: true,
  node_ls: true,
  job_ls: true,
  transfer: true,
  subagent: true,
  subagent_fork: true,
}

function committedDefaultTarget(row: ObservedRow): { target: string | null } | undefined {
  if (outcome(row) !== 'ok') return undefined
  const text = row.result.trim()
  if (row.tool === 'set_default_target') {
    if (text === 'default target cleared') return { target: null }
    const match = /^default target: (\S+)/mu.exec(text)
    if (match) return { target: match[1] }
    if (object(row.input))
      return { target: typeof row.input.target === 'string' ? row.input.target : null }
    return undefined
  }
  if (row.tool === 'get_default_target') {
    if (text === 'default target not set') return { target: null }
    const match = /^default target: (\S+)/mu.exec(text)
    if (match) return { target: match[1] }
  }
  return undefined
}

function operationKey(row: ObservedRow, effectiveTarget: string | null): string {
  if (row.observation?.operation !== undefined) return 'operation:' + row.observation.operation
  let input = row.input
  if (object(input)) {
    const normalized: Record<string, unknown> = { ...input }
    delete normalized.target
    input = normalized
  }
  return JSON.stringify([row.tool, canonicalArgs(input), effectiveTarget])
}

// Operation identity includes the target that was actually in effect when the
// call ran: an omitted target follows the committed default at that point, not
// the default at some later row or the raw argument spelling.
export function semanticKeys(rows: readonly ObservedRow[]): string[] {
  let current: string | null = null
  return rows.map((row) => {
    const explicit =
      object(row.input) && typeof row.input.target === 'string' ? row.input.target : undefined
    const effectiveTarget =
      explicit !== undefined ? explicit : Object.hasOwn(noDefaultTarget, row.tool) ? null : current
    const key = operationKey(row, effectiveTarget)
    const update = committedDefaultTarget(row)
    if (update !== undefined) current = update.target
    return key
  })
}

export function semanticKey(row: ObservedRow): string {
  const explicit =
    object(row.input) && typeof row.input.target === 'string' ? row.input.target : null
  return operationKey(row, explicit)
}
