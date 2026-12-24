import fs from 'node:fs'
import path from 'node:path'

import { questions } from './catalog.ts'
import { codeModeRoute } from './code-mode-rows.ts'
import { semanticDispatchProof } from './dispatch-evidence.ts'
import { impactSubmission } from './impact-files.ts'
import { impactServerProof } from './server-evidence.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { PairedArm } from '../runtime/config.ts'

const SOURCE = path.join(questions, 'impact', 'project')
const SYMBOL = 'OWNER_KEY'
const DECLARATION = 'src/registry.mjs'
const MAX_OUTPUT = 64 * 1024

export interface ExpectedReference {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly content: string
  readonly owner: string
}

export interface ImpactVerdict {
  readonly pass: boolean
  readonly output?: string | undefined
  readonly criterion: string
  readonly detail?: string | undefined
  readonly resultBytes?: number | undefined
}

function compareName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** One code-token occurrence scan, independent of the scripted transform. */
function codeOccurrences(line: string, symbol: string): number[] {
  const found: number[] = []
  let index = 0
  while (index < line.length) {
    if (line.startsWith('//', index)) break
    const char = line[index]
    if (char === "'" || char === '"' || char === '`') {
      index += 1
      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2
          continue
        }
        if (line[index] === char) {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (/[A-Za-z_$]/u.test(char ?? '')) {
      let end = index + 1
      while (end < line.length && /[\w$]/u.test(line[end] ?? '')) end += 1
      if (line.slice(index, end) === symbol) found.push(index)
      index = end
      continue
    }
    index += 1
  }
  return found
}

export function expectedReferences(source = SOURCE): ExpectedReference[] {
  const owners: unknown = JSON.parse(
    fs.readFileSync(path.join(source, '..', 'owners.json'), 'utf8'),
  )
  const ownersRecord = recordOf(owners)
  if (ownersRecord === undefined) throw new Error('invalid impact owners seed')
  const files = fs.readdirSync(path.join(source, 'src'))
  const rows: ExpectedReference[] = []
  const seen = new Set<string>()
  for (const file of files) {
    if (!file.endsWith('.mjs')) continue
    const relative = `src/${file}`
    const text = fs.readFileSync(path.join(source, 'src', file), 'utf8')
    if (relative !== DECLARATION) {
      const imports = new RegExp(
        `import\\s*\\{[^}]*\\b${SYMBOL}\\b[^}]*\\}\\s*from\\s*['"]\\./registry\\.mjs['"]`,
        'u',
      )
      if (!imports.test(text)) continue
    }
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      for (const column of codeOccurrences(line, SYMBOL)) {
        const key = `${relative}:${index + 1}:${column + 1}`
        if (seen.has(key)) continue
        seen.add(key)
        const owner = ownersRecord[line.trim()]
        if (typeof owner !== 'string')
          throw new Error(`impact owners seed has no owner for ${relative}:${index + 1}`)
        rows.push({
          path: relative,
          line: index + 1,
          column: column + 1,
          content: line,
          owner,
        })
      }
    }
  }
  return rows.toSorted((left, right) => {
    if (left.path !== right.path) return compareName(left.path, right.path)
    if (left.line !== right.line) return left.line - right.line
    return left.column - right.column
  })
}

function sameReference(actual: unknown, expected: ExpectedReference): boolean {
  const row = recordOf(actual)
  if (row === undefined) return false
  const keys = Object.keys(row).toSorted(compareName)
  if (JSON.stringify(keys) !== JSON.stringify(['column', 'content', 'line', 'owner', 'path']))
    return false
  return (
    row['path'] === expected.path &&
    row['line'] === expected.line &&
    row['column'] === expected.column &&
    row['content'] === expected.content &&
    row['owner'] === expected.owner
  )
}

/**
 * Judge the submitted impact answer from content alone, against references
 * recomputed from the protected question seed. Command strings and call order
 * are not graded; duplicate, missing, extra, decoy, wrong-owner, reordered,
 * modified-input, and link-replacement submissions fail.
 */
export function gradeImpact(work: string, rows: readonly ToolRow[]): ImpactVerdict {
  const criterion =
    'independent references and MCP owners from protected seed, sorted unique rows, pristine inputs, only impact.json created'
  const fail = (detail: string): ImpactVerdict => ({ pass: false, criterion, detail })
  let expected: ExpectedReference[]
  try {
    expected = expectedReferences()
  } catch {
    return fail('protected reference data unavailable or invalid')
  }
  const output = impactSubmission(work, SOURCE, MAX_OUTPUT)
  if (typeof output === 'string') return fail(output)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output))
  } catch {
    return fail('impact.json is not valid UTF-8 JSON')
  }
  const record = recordOf(parsed)
  if (record === undefined) return fail('impact.json must be an object')
  const keys = Object.keys(record).toSorted(compareName)
  if (JSON.stringify(keys) !== JSON.stringify(['references']))
    return fail('impact.json must carry only references')
  if (!Array.isArray(record['references'])) return fail('impact.json references must be an array')
  const references = record['references']
  if (references.length !== expected.length)
    return fail(`expected ${expected.length} distinct references, got ${references.length}`)
  for (const [index, expectedRow] of expected.entries()) {
    if (!sameReference(references[index], expectedRow))
      return fail(`reference ${index + 1} differs from independent expected row`)
  }
  return {
    pass: true,
    criterion,
    detail: `content matches ${expected.length} independent references (${rows.length} observed tool calls)`,
    resultBytes: output.length,
  }
}

const NODE = 'node:bench'
const WORKSPACE = 'ws:lab'
const WORKSPACE_NAME = 'lab'
const WORK_ROOT = '/work'
const RESULT_FILE = 'impact.json'

function normalizePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return path.posix.normalize(value).replace(/\/$/u, '')
}

function successful(row: ToolRow): boolean {
  if (!row.callId || row.status !== 'completed') return false
  if (recordOf(row)?.['isError'] === true) return false
  const text = row.result.trimStart()
  if (
    /^(?:upstream_error\b|target_denied:|target_required:|target_invalid:|bad_frame:|cancelled:|permission_denied:|path_invalid:|timeout:|mcp_unavailable:|lsp_unavailable:|node_offline:|connection_closed:|gone:|precondition_failed:)/u.test(
      text,
    )
  )
    return false
  if (text.startsWith('{')) {
    try {
      if (recordOf(JSON.parse(text))?.isError === true) return false
    } catch {
      // A plain text result may begin with a brace; only a rejected JSON envelope fails.
    }
  }
  return true
}

interface PageLine {
  readonly number?: number
  text: string
}

/** Document lines from the rendered page, with folding restored when present. */
function pageLines(result: string): PageLine[] {
  const lines: PageLine[] = []
  let current: PageLine | undefined
  for (const raw of result.split('\n')) {
    const match = /^(\d+):(.*)$/u.exec(raw)
    if (match !== null) {
      current = { number: Number(match[1]), text: match[2] ?? '' }
      lines.push(current)
      continue
    }
    if (raw.startsWith('↳') && current !== undefined) {
      current.text += raw.slice(1)
      continue
    }
    if (/^(?:next|stored): /u.test(raw)) continue
    current = { text: raw }
    lines.push(current)
  }
  return lines
}

function locationRows(result: string): { path: string; line: number; column: number }[] {
  const rows: { path: string; line: number; column: number }[] = []
  for (const entry of pageLines(result)) {
    const match = /^\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|$/u.exec(entry.text)
    if (match === null) continue
    const file = normalizePath(match[1])
    if (file === undefined) continue
    rows.push({ path: file, line: Number(match[2]), column: Number(match[3]) })
  }
  return rows
}

function referenceKey(row: { path: string; line: number; column: number }): string {
  return `${row.path}:${row.line}:${row.column}`
}

function validDiagnostics(row: ToolRow): boolean {
  if (row.tool !== 'lsp_diagnostics' || !successful(row)) return false
  const input = recordOf(row.input)
  if (input?.['target'] !== WORKSPACE || normalizePath(input['path']) !== DECLARATION) return false
  if (row.result.trim().length === 0) return false
  return pageLines(row.result).some((line) =>
    /^\|\s*\d+\s*\|\s*\d+\s*\|\s*(?:error|warning|information|hint|diagnostic)\s*\|/u.test(
      line.text,
    ),
  )
}

function validReferences(row: ToolRow, expectedKeys: ReadonlySet<string>): boolean {
  if (row.tool !== 'lsp_references' || !successful(row)) return false
  const input = recordOf(row.input)
  if (input?.['target'] !== WORKSPACE || normalizePath(input['path']) !== DECLARATION) return false
  if (input['line'] !== 1 || input['column'] !== 14) return false
  if (input['include_declaration'] === false) return false
  if (row.result.trim().length === 0) return false
  const rows = locationRows(row.result)
  if (rows.length === 0) return false
  const keys = new Set(rows.map(referenceKey))
  if (keys.size !== expectedKeys.size) return false
  if (!rows.every((hit) => expectedKeys.has(referenceKey(hit)))) return false
  return [...expectedKeys].every((key) => keys.has(key))
}

function selectedLineNumbers(tokens: readonly string[], total: number): number[] | undefined {
  const spans: [number, number][] = []
  for (const token of tokens) {
    if (token === 'raw') continue
    if (token.startsWith('folded:')) return undefined
    let match = /^(\d+)$/u.exec(token)
    if (match !== null) {
      const line = Number(match[1])
      spans.push([line, line])
      continue
    }
    match = /^(\d+)-(\d+)$/u.exec(token)
    if (match !== null) {
      spans.push([Number(match[1]), Number(match[2])])
      continue
    }
    match = /^(\d+)-$/u.exec(token)
    if (match !== null) {
      spans.push([Number(match[1]), total])
      continue
    }
    match = /^-(\d+)$/u.exec(token)
    if (match !== null) {
      const count = Number(match[1])
      spans.push([Math.max(1, total - count + 1), total])
      continue
    }
    match = /^(\d+)\+(\d+)$/u.exec(token)
    if (match !== null) {
      const from = Number(match[1])
      const count = Number(match[2])
      if (count <= 0) return undefined
      spans.push([from, from + count - 1])
      continue
    }
    return undefined
  }
  if (spans.length === 0)
    return Array.from({ length: Math.min(total, 2000) }, (_, index) => index + 1)
  const clamped = spans
    .map(([start, end]): [number, number] => [Math.max(1, start), Math.min(total, end)])
    .filter(([start, end]) => start <= end)
    .toSorted((left, right) => left[0] - right[0])
  const merged: [number, number][] = []
  for (const [start, end] of clamped) {
    const last = merged.at(-1)
    if (last !== undefined && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  const out: number[] = []
  for (const [start, end] of merged) {
    for (let line = start; line <= end; line += 1) out.push(line)
  }
  return out
}

function readLineCoverage(row: ToolRow, sourceLines: readonly string[]): Map<number, string> {
  const coverage = new Map<number, string>()
  const input = recordOf(row.input)
  const selector = input?.['selector']
  const tokens =
    Array.isArray(selector) && selector.every((token): token is string => typeof token === 'string')
      ? selector
      : undefined
  const lines = pageLines(row.result)
  if (tokens?.includes('raw') === true) {
    const texts = lines.map((line) => line.text)
    if (texts.length > 0 && texts.at(-1) === '' && row.result.endsWith('\n')) texts.pop()
    const total = sourceLines.length
    if (texts.length === total && texts.every((text, index) => text === sourceLines[index]))
      return new Map(sourceLines.map((text, index): [number, string] => [index + 1, text]))
    const selected = tokens === undefined ? undefined : selectedLineNumbers(tokens, total)
    if (selected !== undefined && selected.length === texts.length) {
      for (const [index, lineNumber] of selected.entries()) {
        const text = texts[index]
        if (text !== undefined && text === sourceLines[lineNumber - 1])
          coverage.set(lineNumber, text)
      }
    }
    return coverage
  }
  for (const line of lines) {
    if (line.number === undefined) continue
    const text = sourceLines[line.number - 1]
    if (text !== undefined && line.text === text) coverage.set(line.number, text)
  }
  return coverage
}

function ownerCall(row: ToolRow, name: string): boolean {
  if (row.tool !== 'mcp_tool_call') return false
  const input = recordOf(row.input)
  return input?.['server'] === 'owner' && input?.['tool'] === name
}

function scriptedObservedReferences(row: ToolRow, expected: readonly ExpectedReference[]): boolean {
  if (!ownerCall(row, 'observed_references') || !successful(row)) return false
  let replies: unknown
  try {
    replies = JSON.parse(row.result)
  } catch {
    return false
  }
  if (!Array.isArray(replies) || replies.length !== 2) return false
  const records = replies.map(recordOf)
  const semantic = records.find((item) => item?.['mode'] === 'semantic')
  const broken = records.find((item) => item?.['mode'] === 'broken')
  const good = semantic?.['result']
  const error = recordOf(broken?.['error'])
  if (!Array.isArray(good) || good.length !== expected.length + 1 || error?.['code'] !== -32603)
    return false
  const locations = new Set(
    good.map((item) => {
      const location = recordOf(item)
      const start = recordOf(recordOf(location?.['range'])?.['start'])
      return JSON.stringify([location?.['uri'], start?.['line'], start?.['character']])
    }),
  )
  if (locations.size !== expected.length) return false
  return expected.every((hit) =>
    locations.has(JSON.stringify(['file:///work/' + hit.path, hit.line - 1, hit.column - 1])),
  )
}

function sharedImpactChain(
  rows: readonly ToolRow[],
  expected: readonly ExpectedReference[],
  expectedKeys: ReadonlySet<string>,
  sourceLines: ReadonlyMap<string, readonly string[]>,
): boolean {
  let openIndex: number | undefined
  for (const [index, row] of rows.entries()) {
    const input = recordOf(row.input)
    const target = input?.['target']
    if (target !== undefined) {
      if (target === WORKSPACE) {
        // The opened workspace is the only data target.
      } else if (target === NODE) {
        if (
          ![
            'ws_open',
            'ws_ls',
            'ws_stat',
            'node_info',
            'node_ls',
            'mcp_ls',
            'lsp_stat',
            'lsp_ls',
            'lsp_capabilities',
          ].includes(row.tool)
        )
          return false
      } else {
        return false
      }
    }
    if (row.tool === 'write' || row.tool === 'edit' || row.tool === 'delete') {
      if (
        row.tool === 'delete' ||
        input?.['target'] !== WORKSPACE ||
        normalizePath(input?.['path']) !== RESULT_FILE
      )
        return false
    }
    if (row.tool === 'ws_open') {
      if (
        input?.['target'] !== NODE ||
        normalizePath(input?.['path']) !== WORK_ROOT ||
        (input?.['name'] !== undefined && input?.['name'] !== WORKSPACE_NAME)
      )
        return false
      if (openIndex === undefined && successful(row)) {
        const boundTarget = /(?:^|\s)target=([^\s]+)/u.exec(row.result)?.[1]
        if (
          (boundTarget === undefined || boundTarget === WORKSPACE) &&
          /(?:^|\s)node=bench workspace=lab path=\/work(?=\s|$)/u.test(row.result)
        )
          openIndex = index
      }
    }
  }
  if (openIndex === undefined) return false
  let diagnosed = false
  let referenced = false
  let submitted = false
  const reads = new Map<string, Map<number, string>>()
  const covered = new Set<string>()
  for (let index = openIndex; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.tool === 'lsp_diagnostics') {
      if (validDiagnostics(row)) diagnosed = true
      continue
    }
    if (row.tool === 'lsp_references') {
      if (diagnosed && validReferences(row, expectedKeys)) referenced = true
      continue
    }
    if (row.tool === 'read') {
      const input = recordOf(row.input)
      const file = normalizePath(input?.['path'])
      if (file === undefined || !sourceLines.has(file)) continue
      if (input?.['target'] !== WORKSPACE || !successful(row)) continue
      const source = sourceLines.get(file)
      if (source === undefined) continue
      const coverage = readLineCoverage(row, source)
      if (coverage.size === 0) continue
      const merged = reads.get(file) ?? new Map<number, string>()
      for (const [line, text] of coverage) merged.set(line, text)
      reads.set(file, merged)
      continue
    }
    if (ownerCall(row, 'owner')) {
      const input = recordOf(row.input)
      if (input?.['target'] !== WORKSPACE) return false
      if (!successful(row)) continue
      const text = recordOf(input?.['arguments'])?.['text']
      if (typeof text !== 'string') return false
      const hit = expected.find((item) => item.content === text)
      if (hit === undefined) return false
      if (reads.get(hit.path)?.get(hit.line) !== hit.content) return false
      let answer: unknown
      try {
        answer = JSON.parse(row.result)
      } catch {
        return false
      }
      const reply = recordOf(answer)
      if (reply?.['owner'] !== hit.owner || reply?.['text'] !== text.trim()) return false
      if (referenced) covered.add(referenceKey(hit))
      continue
    }
    if (row.tool === 'write' && successful(row) && covered.size === expected.length)
      submitted = true
  }
  return submitted
}

const codeModeImpactWorkspaces = new Map([[NODE, WORKSPACE_NAME]])
const codeModeImpactDiscovery: Readonly<Record<string, true>> = {
  mcp_tool_describe: true,
  lsp_ls: true,
  lsp_stat: true,
  lsp_capabilities: true,
}

function codeModeImpactChain(rows: readonly ToolRow[], observations: string | undefined): boolean {
  if (
    !observations ||
    !codeModeRoute(rows, codeModeImpactWorkspaces, RESULT_FILE, codeModeImpactDiscovery)
  )
    return false
  const expected = expectedReferences()
  return (
    semanticDispatchProof(observations, 'code-mode', expected) &&
    impactServerProof(observations, expected)
  )
}

export interface ImpactChainOptions {
  readonly path?: PairedArm
  readonly observations?: string
}

// Admission is separate from the content verdict. Neither a correct prewritten
// file nor an echoed tool result is a successful semantic workload. Live runs
// accept discovery and interleaved reads/owner lookups; scripted calibration
// also keeps its exact requested sequence and observed_references receipt.
export function impactChain(
  rows: readonly ToolRow[],
  scripted = true,
  options: ImpactChainOptions = {},
): boolean {
  if (options.path === 'code-mode') return codeModeImpactChain(rows, options.observations)
  const expected = expectedReferences()
  if (rows.length === 0) return false
  const ids = new Set<string>()
  for (const row of rows) {
    if (!row.callId || ids.has(row.callId)) return false
    ids.add(row.callId)
  }
  const expectedKeys = new Set(expected.map(referenceKey))
  const sourceLines = new Map<string, string[]>()
  for (const hit of expected) {
    if (sourceLines.has(hit.path)) continue
    const lines = fs.readFileSync(path.join(SOURCE, hit.path), 'utf8').split(/\r?\n/u)
    if (lines.at(-1) === '') lines.pop()
    sourceLines.set(hit.path, lines)
  }
  if (!sharedImpactChain(rows, expected, expectedKeys, sourceLines)) return false
  const paired = options.path === 'direct'
  if (
    paired &&
    (!options.observations ||
      !semanticDispatchProof(options.observations, 'direct', expected) ||
      !impactServerProof(options.observations, expected))
  )
    return false
  if (!scripted) return true
  const paths = new Set(expected.map((hit) => hit.path))
  const start = paired ? 4 : 5
  if (rows.length !== start + 1 + paths.size + expected.length) return false
  if (!rows.every(successful)) return false
  const [open, catalog, diagnostics, references, observed] = rows
  if (
    open === undefined ||
    catalog === undefined ||
    diagnostics === undefined ||
    references === undefined ||
    observed === undefined ||
    open.tool !== 'ws_open' ||
    catalog.tool !== 'mcp_ls' ||
    recordOf(catalog.input)?.['target'] !== WORKSPACE ||
    !validDiagnostics(diagnostics) ||
    !validReferences(references, expectedKeys) ||
    (!paired && !scriptedObservedReferences(observed, expected)) ||
    rows.slice(1).some((row) => recordOf(row.input)?.['target'] !== WORKSPACE)
  )
    return false
  const bound = start + paths.size
  for (const row of rows.slice(start, bound)) {
    const input = recordOf(row.input)
    const file = normalizePath(input?.['path'])
    if (
      row.tool !== 'read' ||
      input?.['target'] !== WORKSPACE ||
      file === undefined ||
      !paths.delete(file) ||
      row.result.trimEnd() !== fs.readFileSync(path.join(SOURCE, file), 'utf8').trimEnd()
    )
      return false
  }
  if (paths.size !== 0) return false
  const owners = new Map(expected.map((hit) => [hit.content, hit.owner]))
  for (const row of rows.slice(bound, -1)) {
    const input = recordOf(row.input)
    const text = recordOf(input?.['arguments'])?.['text']
    if (
      typeof text !== 'string' ||
      input?.['target'] !== WORKSPACE ||
      !ownerCall(row, 'owner') ||
      !owners.has(text) ||
      !successful(row)
    )
      return false
    let answer: unknown
    try {
      answer = JSON.parse(row.result)
    } catch {
      return false
    }
    const reply = recordOf(answer)
    if (reply?.['owner'] !== owners.get(text) || reply?.['text'] !== text.trim()) return false
    owners.delete(text)
  }
  if (owners.size !== 0) return false
  const write = rows.at(-1)
  return (
    write !== undefined &&
    write.tool === 'write' &&
    recordOf(write.input)?.['target'] === WORKSPACE &&
    normalizePath(recordOf(write.input)?.['path']) === RESULT_FILE &&
    successful(write)
  )
}
