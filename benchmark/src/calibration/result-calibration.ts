import { object } from 'e2e/harness/arguments'

import { outcome } from '../trace/rows.ts'

import type { ObservedRow } from '../trace/rows.ts'

export type ResultContract = 'read' | 'legacy' | 'none'

export interface ResultCalibrationChecks {
  hint: boolean
  listCall: boolean
  listSuccess: boolean
  listMembership: boolean
  identity: boolean
  firstReadCall: boolean
  firstReadSuccess: boolean
  firstContent: boolean
  nextHint: boolean
  continuationCall: boolean
  continuationSuccess: boolean
  continuationContent: boolean
}

export interface ResultCalibration {
  readonly contract: ResultContract
  readonly pass: boolean
  readonly checks: ResultCalibrationChecks
  readonly reason: string | null
}

interface ResultHint {
  readonly tool: 'read' | 'result_read'
  readonly target: string
  readonly path?: string
  readonly id?: string
  readonly selector: string[]
}

const FIRST_START = 1
const FIRST_END = 2000
const NEXT_START = 2001
const NEXT_END = 4000

function parseField(body: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}:\\s*("(?:[^"\\\\]|\\\\.)*")`, 'u').exec(body)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function parseSelector(body: string): string[] | undefined {
  const match = /\bselector:\s*(\[[^\]]*\])/u.exec(body)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    if (!Array.isArray(value)) return undefined
    const parts: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') return undefined
      parts.push(item)
    }
    return parts
  } catch {
    return undefined
  }
}

function parseHint(content: string, marker: 'read with' | 'next:'): ResultHint | undefined {
  const pattern =
    marker === 'next:'
      ? /(?:^|\n)next:\s+(read|result_read)\s+(\{[^\n]*\})/u
      : /\bread with (read|result_read)\s+(\{[^\n]*\})/u
  const match = pattern.exec(content)
  if (!match) return undefined
  const tool = match[1]
  const body = match[2]
  const target = parseField(body, 'target')
  const selector = parseSelector(body)
  if (!target || !selector) return undefined
  if (tool === 'read') {
    const path = parseField(body, 'path')
    if (!path || !/^[0-9a-f]{32}$/u.test(path) || target !== 'result') return undefined
    return { tool, target, path, selector }
  }
  if (tool === 'result_read') {
    const id = parseField(body, 'id')
    if (!id) return undefined
    return { tool, target, id, selector }
  }
  return undefined
}

function listContains(content: string, id: string) {
  return content.split(/\r?\n/u).some((line) => {
    const row = line.replace(/^\d+:/u, '')
    return row
      .split('|')
      .slice(1, -1)
      .some((cell) => cell.trim() === id)
  })
}

function expectedPage(start: number, end: number) {
  const lines: string[] = []
  for (let line = start; line <= end; line++) lines.push(`${line}:${line}`)
  return lines.join('\n')
}

function pageBody(content: string) {
  const next = /\nnext:\s+(?:read|result_read)\s+\{/u.exec(content)
  return next ? content.slice(0, next.index) : content
}

function rowArgs(row: ObservedRow): Record<string, unknown> | undefined {
  return object(row.input) ? row.input : undefined
}

function isListCall(row: ObservedRow, hint: ResultHint) {
  const args = rowArgs(row)
  if (!args) return false
  if (hint.tool === 'read')
    return row.tool === 'read' && args.target === 'result' && args.path === '.'
  return row.tool === 'result_ls' && args.target === hint.target
}

function isResultRead(row: ObservedRow, hint: ResultHint) {
  const args = rowArgs(row)
  if (!args) return false
  if (hint.tool === 'read')
    return (
      row.tool === 'read' &&
      args.target === 'result' &&
      typeof args.path === 'string' &&
      /^[0-9a-f]{32}$/u.test(args.path) &&
      args.path !== '.'
    )
  return row.tool === 'result_read' && typeof args.id === 'string' && args.id.length > 0
}

function identityMatches(row: ObservedRow, hint: ResultHint) {
  const args = rowArgs(row)
  if (!args) return false
  if (hint.tool === 'read')
    return row.tool === 'read' && args.target === 'result' && args.path === hint.path
  return row.tool === 'result_read' && args.target === hint.target && args.id === hint.id
}

function selectorOf(row: ObservedRow): string | undefined {
  const args = rowArgs(row)
  if (!args) return undefined
  return JSON.stringify(args.selector ?? null)
}

function resultId(hint: ResultHint) {
  return hint.tool === 'read' ? hint.path : hint.id
}

// Separate scripted calibration predicate. It validates the actual stored result
// list, identity and first/continuation page bytes without granting or denying
// the independent task verdict.
export function resultCalibration(
  rows: readonly ObservedRow[],
  expected?: ResultContract,
): ResultCalibration {
  const failed = (
    contract: ResultContract,
    checks: ResultCalibrationChecks,
    reason: string,
  ): ResultCalibration => ({
    contract,
    pass: false,
    checks,
    reason,
  })
  const emptyChecks: ResultCalibrationChecks = {
    hint: false,
    listCall: false,
    listSuccess: false,
    listMembership: false,
    identity: false,
    firstReadCall: false,
    firstReadSuccess: false,
    firstContent: false,
    nextHint: false,
    continuationCall: false,
    continuationSuccess: false,
    continuationContent: false,
  }
  const hints: { index: number; hint: ResultHint }[] = []
  for (const [index, row] of rows.entries()) {
    if (row.tool !== 'shell' || outcome(row) !== 'ok') continue
    const parsed = parseHint(row.result, 'read with')
    if (parsed) hints.push({ index, hint: parsed })
  }
  const selected =
    expected === undefined
      ? hints[0]
      : hints.find((item) => (item.hint.tool === 'read' ? 'read' : 'legacy') === expected)
  if (!selected) {
    if (hints.length === 0)
      return failed(
        'none',
        emptyChecks,
        'stored result hint missing from a successful shell receipt',
      )
    return failed(
      hints[0].hint.tool === 'read' ? 'read' : 'legacy',
      emptyChecks,
      `stored result hint did not provide the required ${expected} contract`,
    )
  }
  const { index: shellIndex, hint } = selected
  const contract: ResultContract = hint.tool === 'read' ? 'read' : 'legacy'
  const checks: ResultCalibrationChecks = {
    ...emptyChecks,
    hint: shellIndex >= 0,
  }
  if (
    expected === 'read' &&
    rows.some((row) => row.tool === 'result_ls' || row.tool === 'result_read')
  )
    return failed(contract, checks, 'legacy result tools are not allowed for the read contract')
  const id = resultId(hint)
  if (!id) return failed(contract, checks, 'stored result hint has no logical identity')

  const lists = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => index > shellIndex && isListCall(row, hint))
  checks.listCall = lists.length === 1
  const list = lists[0]
  if (!list || lists.length !== 1)
    return failed(contract, checks, 'exactly one result list call is required')
  checks.listSuccess = outcome(list.row) === 'ok'
  checks.listMembership = listContains(list.row.result, id)
  if (!checks.listSuccess) return failed(contract, checks, 'result list call did not succeed')
  if (!checks.listMembership)
    return failed(contract, checks, 'result list did not contain the hinted identity')

  const reads = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => index > list.index && isResultRead(row, hint))
  checks.firstReadCall = reads.length >= 1
  const first = reads[0]
  if (!first) return failed(contract, checks, 'first result read call is missing')
  checks.identity = identityMatches(first.row, hint)
  checks.firstReadSuccess = outcome(first.row) === 'ok'
  checks.firstContent = pageBody(first.row.result) === expectedPage(FIRST_START, FIRST_END)
  if (!checks.identity)
    return failed(contract, checks, 'first result read changed the listed identity')
  if (!checks.firstReadSuccess) return failed(contract, checks, 'first result read did not succeed')
  if (!checks.firstContent)
    return failed(contract, checks, 'first result read did not return the first page bytes')

  const next = parseHint(first.row.result, 'next:')
  checks.nextHint = next !== undefined
  if (!next) return failed(contract, checks, 'first result read receipt lacked the next selector')
  if (
    next.tool !== hint.tool ||
    next.target !== hint.target ||
    (hint.tool === 'read' ? next.path !== hint.path : next.id !== hint.id)
  )
    return failed(contract, checks, 'next selector receipt changed the result identity')

  const continuations = reads.filter(({ index }) => index > first.index)
  checks.continuationCall = continuations.length === 1
  const continuation = continuations[0]
  if (!continuation || !checks.continuationCall)
    return failed(contract, checks, 'exactly one continuation read call is required')
  const args = rowArgs(continuation.row)
  const selector = args?.selector
  const selectorMatches =
    Array.isArray(selector) &&
    selector.length === next.selector.length &&
    selector.every((item, index) => item === next.selector[index])
  if (!identityMatches(continuation.row, hint))
    return failed(contract, checks, 'continuation read changed the result identity')
  if (!selectorMatches)
    return failed(contract, checks, 'continuation read did not use the next selector')
  if (selectorOf(continuation.row) === selectorOf(first.row))
    return failed(contract, checks, 'continuation read repeated the first selector')
  checks.continuationSuccess = outcome(continuation.row) === 'ok'
  checks.continuationContent =
    pageBody(continuation.row.result) === expectedPage(NEXT_START, NEXT_END)
  if (!checks.continuationSuccess)
    return failed(contract, checks, 'continuation read did not succeed')
  if (!checks.continuationContent)
    return failed(contract, checks, 'continuation read did not return the next page bytes')
  return { contract, pass: true, checks, reason: null }
}
