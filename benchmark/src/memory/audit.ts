import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { object } from 'e2e/harness/arguments'

import type { MemorySource } from './arms.ts'

interface MemoryAuditRecord {
  readonly target: string
  readonly source: MemorySource
  readonly differentEnvironment: boolean
  readonly probes: Readonly<Record<string, boolean>>
}

/** Sanitized request evidence: fixture probes and routing metadata, never memory text. */
export interface MemoryAuditBlock {
  readonly hash: string
  readonly bytes: number
  readonly contentBytes: number
  readonly probes: Readonly<Record<string, boolean>>
  readonly sources: readonly string[]
  readonly records: readonly MemoryAuditRecord[]
}

export interface MemoryAuditAnalysis {
  readonly memoryPresent: boolean
  /** Null means the provider tool definitions were not observed. */
  readonly memoryTools: readonly string[] | null
  readonly blocks: readonly MemoryAuditBlock[]
  readonly bytes: number
  readonly contentBytes: number
  readonly probes: Readonly<Record<string, boolean>>
  readonly leaks: readonly string[]
  readonly sources: readonly string[]
}

export interface MemoryAuditEntry extends MemoryAuditAnalysis {
  readonly request: number
  readonly step?: number
  readonly stage?: string | null
  readonly phase?: string
}

export interface MemoryAuditOptions {
  readonly path: string
  readonly sentinels: readonly string[]
  readonly probes: readonly string[]
}

const BLOCK = /<memories>[\s\S]*?<\/memories>/gu
const RECORD =
  /^\[(global|(?:ws|node):[\w.-]+), [^\s,\]]+, (local|hindsight|fallback)\]( \(from another environment; verify here\))? ("[^\n]*")$/gmu
const MEMORY_TOOLS = {
  recall: true,
  retain: true,
  memory_edit: true,
  forget: true,
  memory_delete: true,
}

export function isMemoryTool(name: string): boolean {
  return Object.hasOwn(MEMORY_TOOLS, name)
}

export function hasToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'iu').test(text)
}

function toolNames(body: unknown): string[] | null {
  if (!object(body) || !Array.isArray(body.tools)) return null
  const names = new Set<string>()
  for (const tool of body.tools) {
    if (!object(tool)) continue
    const definition = object(tool.function) ? tool.function : tool
    const name = definition.name
    if (typeof name === 'string' && isMemoryTool(name)) names.add(name)
  }
  return [...names].sort()
}

function collectTexts(value: unknown, out: { text: string; user: boolean }[], user = false): void {
  if (typeof value === 'string') {
    out.push({ text: value, user })
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTexts(item, out, user)
    return
  }
  if (!object(value)) return
  const fromUser = value.role === undefined ? user : value.role === 'user'
  if (typeof value.text === 'string') out.push({ text: value.text, user: fromUser })
  if (value.type !== 'tool_result') collectTexts(value.content, out, fromUser)
  collectTexts(value.system, out)
  collectTexts(value.messages, out)
}

function probeMap(value: string, probes: readonly string[]): Record<string, boolean> {
  return Object.fromEntries(probes.map((probe) => [probe, hasToken(value, probe)]))
}

function memoryRecords(block: string, probes: readonly string[]): MemoryAuditRecord[] {
  const records: MemoryAuditRecord[] = []
  for (const [, target, source, warning, payload] of block.matchAll(RECORD)) {
    if (target === undefined || payload === undefined) continue
    if (source !== 'local' && source !== 'hindsight' && source !== 'fallback') continue
    try {
      const text: unknown = JSON.parse(payload)
      if (typeof text === 'string') {
        records.push({
          target,
          source,
          differentEnvironment: warning !== undefined,
          probes: probeMap(text, probes),
        })
      }
    } catch {
      // A malformed textual claim is not a memory record.
    }
  }
  return records
}

/** Inspect a provider request body or a scripted transform's message list. */
export function analyzeRequestBody(
  body: unknown,
  sentinels: readonly string[],
  probes: readonly string[],
): MemoryAuditAnalysis {
  const texts: { text: string; user: boolean }[] = []
  collectTexts(body, texts)
  const joined = texts.map(({ text }) => text).join('\n')
  const raw = (() => {
    try {
      return JSON.stringify(body) ?? ''
    } catch {
      return joined
    }
  })()
  const leaks = sentinels.filter((sentinel) => raw.includes(sentinel))
  const blocks: MemoryAuditBlock[] = []
  for (const { text, user } of texts) {
    for (const [block] of text.matchAll(BLOCK)) {
      const records = user ? memoryRecords(block, probes) : []
      const bytes = Buffer.byteLength(block, 'utf8')
      blocks.push({
        hash: createHash('sha256').update(block).digest('hex'),
        bytes,
        contentBytes: bytes - '<memories></memories>'.length,
        probes: probeMap(block, probes),
        sources: [...new Set(records.map(({ source }) => source))].sort(),
        records,
      })
    }
  }
  return {
    memoryPresent: blocks.length > 0,
    memoryTools: toolNames(body),
    blocks,
    bytes: blocks.reduce((sum, block) => sum + block.bytes, 0),
    contentBytes: blocks.reduce((sum, block) => sum + block.contentBytes, 0),
    probes: probeMap(joined, probes),
    leaks,
    sources: [...new Set(blocks.flatMap(({ sources }) => sources))].sort(),
  }
}

export function appendAudit(
  file: string,
  entry: Omit<MemoryAuditEntry, keyof MemoryAuditAnalysis> & MemoryAuditAnalysis,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

export function readAudit(file: string): MemoryAuditEntry[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only appendAudit writes this private run log.
      return JSON.parse(line) as MemoryAuditEntry
    })
}
