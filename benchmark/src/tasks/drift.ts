import fs from 'node:fs'
import path from 'node:path'

import { submissionFile } from '../runtime/workspace-files.ts'

import { codeModeRoute } from './code-mode-rows.ts'
import { driftDispatchProof } from './dispatch-evidence.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { PairedArm } from '../runtime/config.ts'

export const DRIFT_COMPONENTS = 128
const MAX_OUTPUT = 64 * 1024
const MAX_INPUT = 256 * 1024

export interface DriftInventories {
  readonly a: string
  readonly b: string
}

export interface DriftVerdict {
  readonly pass: boolean
  readonly criterion: string
  readonly detail: string
  readonly resultBytes?: number
}

export interface DriftAnswer {
  readonly direction: 'A->B'
  readonly changed: readonly string[]
  readonly missing: readonly string[]
  readonly added: readonly string[]
}

function prng(seed: number) {
  let state = seed >>> 0 || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function integer(random: () => number, min: number, max: number) {
  return min + Math.floor(random() * (max - min + 1))
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[integer(random, 0, values.length - 1)]
}

function shuffle<T>(random: () => number, input: readonly T[]): T[] {
  const out = [...input]
  for (let i = out.length - 1; i > 0; i--) {
    const j = integer(random, 0, i)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

const owners = ['core', 'edge', '数据', 'runtime', '平台'] as const
const tags = ['stable', '实验', 'canary', '公共', 'nested'] as const

function componentName(index: number): string {
  const base = `component-${String(index).padStart(3, '0')}`
  if (index % 11 === 0) return `模块-${base}`
  if (index % 13 === 0) return `café-${base}`
  if (index % 17 === 0) return `组件-Ω-${base}`
  if (index % 19 === 0) return `naïve-${base}`
  return base
}

interface Component {
  name: string
  revision: number
  owner: { team: string; level: number }
  deps: string[]
  config: {
    enabled: boolean
    retries: number
    limits: { cpu: number; memoryMb: number }
    tags: string[]
  }
}

function makeBase(seed: number): Component[] {
  const random = prng(seed * 2654435761)
  return Array.from({ length: DRIFT_COMPONENTS }, (_, index) => {
    const name = componentName(index)
    const dep = componentName((index + 7) % DRIFT_COMPONENTS)
    return {
      name,
      revision: integer(random, 1, 5),
      owner: { team: pick(random, owners), level: integer(random, 1, 4) },
      deps: [dep, componentName((index + 23) % DRIFT_COMPONENTS)],
      config: {
        enabled: random() > 0.2,
        retries: integer(random, 0, 4),
        limits: {
          cpu: integer(random, 1, 4),
          memoryMb: 128 * integer(random, 1, 8),
        },
        tags: [pick(random, tags), pick(random, tags)],
      },
    }
  })
}

function line(value: Component): string {
  return JSON.stringify(value)
}

// The two inventories come from one seed, but only the seed-independent names,
// ordering and mutation choices make the answer. Seed 0 is the identical case.
export function driftInventories(seed: number): DriftInventories {
  if (!Number.isSafeInteger(seed) || seed < 0)
    throw new Error('Drift seed must be a non-negative safe integer')
  const base = makeBase(seed)
  const orderA = shuffle(prng(seed * 1103515245 + 12345), base)
  if (seed === 0) {
    const rotated = [...base.slice(1), base[0]]
    return { a: `${orderA.map(line).join('\n')}\n`, b: `${rotated.map(line).join('\n')}\n` }
  }
  const random = prng(seed * 40503 + 7919)
  const indices = shuffle(
    prng(seed * 2246822519 + 3266489917),
    Array.from({ length: DRIFT_COMPONENTS }, (_, index) => index),
  )
  const changed = new Set(indices.slice(0, 10))
  const removed = new Set(indices.slice(10, 17))
  const b: Component[] = []
  for (const [index, item] of base.entries()) {
    if (removed.has(index)) continue
    if (!changed.has(index)) {
      b.push(item)
      continue
    }
    const limits = item.config.limits
    if (index % 3 === 2) {
      b.push({
        ...item,
        owner: { ...item.owner, team: item.owner.team === '数据' ? '核心' : '数据' },
        config: { ...item.config, tags: [...item.config.tags, '改版'] },
      })
    } else {
      const bump = index % 3 === 1
      b.push({
        ...item,
        revision: item.revision + (bump ? 1 : 0),
        config: {
          ...item.config,
          limits: bump
            ? { ...limits, memoryMb: limits.memoryMb + 128 }
            : { ...limits, cpu: limits.cpu + 1 },
        },
      })
    }
  }
  for (let k = 0; k < 9; k++) {
    const name = k % 3 === 0 ? `新增-${seed}-${k}` : `added-${seed}-${k}`
    b.push({
      name,
      revision: integer(random, 2, 8),
      owner: { team: pick(random, owners), level: integer(random, 1, 4) },
      deps: [componentName(integer(random, 0, DRIFT_COMPONENTS - 1))],
      config: {
        enabled: k % 2 === 0,
        retries: integer(random, 0, 3),
        limits: { cpu: integer(random, 1, 3), memoryMb: 64 * integer(random, 1, 6) },
        tags: [pick(random, tags), '新增'],
      },
    })
  }
  const orderB = shuffle(prng(seed * 2654435761 + 97), b)
  return {
    a: `${orderA.map(line).join('\n')}\n`,
    b: `${orderB.map(line).join('\n')}\n`,
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`
}

function parseInventory(text: string): Map<string, unknown> {
  const map = new Map<string, unknown>()
  for (const [index, raw] of text.split('\n').entries()) {
    if (raw.trim() === '') continue
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error(`invalid drift inventory line ${index + 1}`)
    const record = value as Record<string, unknown>
    if (typeof record.name !== 'string' || map.has(record.name))
      throw new Error(`invalid or duplicate drift component on line ${index + 1}`)
    map.set(record.name, record)
  }
  return map
}

export function compareName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function driftExpected(a: string, b: string): DriftAnswer {
  const left = parseInventory(a)
  const right = parseInventory(b)
  const changed: string[] = []
  const missing: string[] = []
  const added: string[] = []
  for (const [name, value] of left) {
    if (!right.has(name)) missing.push(name)
    else if (canonical(value) !== canonical(right.get(name))) changed.push(name)
  }
  for (const name of right.keys()) if (!left.has(name)) added.push(name)
  return {
    direction: 'A->B',
    changed: changed.sort(compareName),
    missing: missing.sort(compareName),
    added: added.sort(compareName),
  }
}

function workspaceProblem(root: string, peer: boolean) {
  const node = peer ? 'peer' : 'main'
  const info = fs.lstatSync(root, { throwIfNoEntry: false })
  if (!info?.isDirectory()) return `${node} workspace is missing or unsafe`
  const dir = fs.opendirSync(root)
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (!entry.isFile()) return `non-regular entry in ${node} workspace`
      if (entry.name !== 'inventory.jsonl' && (peer || entry.name !== 'drift.json'))
        return `unexpected side effects in ${node} workspace`
    }
  } finally {
    dir.closeSync()
  }
  return undefined
}

type DriftNode = 'bench' | 'peer'

// Every JSONL row has a unique name. Prove coverage by matching returned bytes
// to the protected original, not by assuming a requested range was delivered.
function inventory(text: string) {
  const lines = text.trimEnd().split('\n')
  return {
    positions: new Map(lines.map((line, index) => [line, index + 1])),
    seen: new Set<number>(),
  }
}

function inventoryRange(token: string, length: number) {
  const match = /^(?:(\d+)(?:([-+])(\d*))?|-(\d+))$/u.exec(token)
  if (!match) return undefined
  const [, first, op, last, tail] = match
  if (tail) return [Math.max(1, length - Number(tail) + 1), length] as const
  const start = Number(first)
  const end = op === '+' ? start + Number(last) - 1 : op === '-' ? Number(last || length) : start
  return [start, end] as const
}

function inventoryReads(rows: readonly ToolRow[], a: string, b: string): string | undefined {
  const data = { bench: inventory(a), peer: inventory(b) }
  const aliases = new Map<string, DriftNode>()
  const ids = new Set<string>()
  let saved: string | undefined
  for (const row of rows) {
    if (!row.callId || ids.has(row.callId)) return 'missing or duplicate tool receipt'
    ids.add(row.callId)
    if (row.status !== 'completed' || ('isError' in row && row.isError)) continue
    if (!row.input || typeof row.input !== 'object' || Array.isArray(row.input)) continue
    const input = row.input as Record<string, unknown>
    const target = input.target === undefined ? saved : input.target
    if (row.tool === 'set_default_target') {
      const selected = /^default target: (\S+)/u.exec(row.result)?.[1]
      if (row.result.trim() !== 'default target cleared' && !selected) continue
      if (input.target !== selected) return 'default target binding mismatch'
      saved = selected
      continue
    }
    if (typeof input.path !== 'string') continue
    if (
      row.tool === 'ws_open' &&
      path.posix.normalize(input.path).replace(/\/$/u, '') === '/work'
    ) {
      const binding = /\bnode=(bench|peer) workspace=([a-z0-9._-]+) path=\/work /u.exec(row.result)
      if (!binding || target !== 'node:' + binding[1]) return 'workspace binding mismatch'
      const alias = 'ws:' + binding[2]
      if (aliases.has(alias)) return 'repeated inventory workspace alias'
      const node = binding[1] as DriftNode
      aliases.set(alias, node)
      aliases.set('node:' + node, node)
      continue
    }
    if (row.tool !== 'read' || path.resolve('/work', input.path) !== '/work/inventory.jsonl')
      continue
    const node = typeof target === 'string' ? aliases.get(target) : undefined
    if (!node || (target === 'node:' + node && !path.isAbsolute(input.path)))
      return 'unbound inventory read'
    const { positions, seen } = data[node]
    const ranges = Array.isArray(input.selector)
      ? input.selector
          .filter(
            (part): part is string =>
              typeof part === 'string' && part !== 'raw' && !part.startsWith('folded:'),
          )
          .map((part) => inventoryRange(part, positions.size))
      : []
    const result = row.result
      .trimEnd()
      .replace(/\r?\n\u21b3/gu, '')
      .replace(/\n+next: read \{ .* \}$/u, '')
    if (!result) continue
    let previous = 0
    for (const line of result.split(/\r?\n/u)) {
      const numbered = /^(\d+):/u.exec(line)
      const position = positions.get(numbered ? line.slice(numbered[0].length) : line)
      if (!position || position <= previous || (numbered && position !== Number(numbered[1])))
        return 'inventory read does not match protected original on ' + node
      if (
        ranges.length &&
        !ranges.some((range) => range && position >= range[0] && position <= range[1])
      )
        return 'inventory read does not match its requested range on ' + node
      previous = position
      seen.add(position)
    }
  }
  if (data.bench.seen.size !== data.bench.positions.size)
    return 'main node content was not actually read in full'
  if (data.peer.seen.size !== data.peer.positions.size)
    return 'peer node content was not actually read in full'
  return undefined
}

const codeModeDriftWorkspaces = new Map([
  ['node:bench', 'lab'],
  ['node:peer', 'mirror'],
])

export function gradeDrift(
  dir: string,
  work: string,
  workB: string,
  rows: readonly ToolRow[],
  options: { readonly path?: PairedArm } = {},
): DriftVerdict {
  const criterion = 'independent A->B diff, sorted names, pristine inputs, no side effects'
  const fail = (detail: string): DriftVerdict => ({ pass: false, criterion, detail })
  const sourceA = submissionFile(`${dir}/grading/drift-a.jsonl`, MAX_INPUT)
  const sourceB = submissionFile(`${dir}/grading/drift-b.jsonl`, MAX_INPUT)
  if (typeof sourceA === 'string' || typeof sourceB === 'string')
    return fail('protected originals unavailable in grading directory')
  const textA = sourceA.toString('utf8')
  const textB = sourceB.toString('utf8')
  let expected: ReturnType<typeof driftExpected>
  try {
    expected = driftExpected(textA, textB)
  } catch {
    return fail('protected originals are not valid inventories')
  }
  const workspaceIssue = workspaceProblem(work, false) ?? workspaceProblem(workB, true)
  if (workspaceIssue) return fail(workspaceIssue)
  const inventoryA = submissionFile(`${work}/inventory.jsonl`, MAX_INPUT)
  if (typeof inventoryA === 'string') return fail(`main inventory is ${inventoryA}`)
  if (!inventoryA.equals(sourceA)) return fail('main inventory was changed')
  const inventoryB = submissionFile(`${workB}/inventory.jsonl`, MAX_INPUT)
  if (typeof inventoryB === 'string') return fail(`peer inventory is ${inventoryB}`)
  if (!inventoryB.equals(sourceB)) return fail('peer inventory was changed')
  const output = submissionFile(`${work}/drift.json`, MAX_OUTPUT)
  if (typeof output === 'string') return fail(`drift.json is ${output}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output))
  } catch {
    return fail('drift.json is not valid UTF-8 JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return fail('drift.json must be an object')
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record).sort(compareName)
  if (
    keys.length !== 4 ||
    keys[0] !== 'added' ||
    keys[1] !== 'changed' ||
    keys[2] !== 'direction' ||
    keys[3] !== 'missing'
  )
    return fail('drift.json must contain only direction, changed, missing, added')
  if (record.direction !== 'A->B') return fail('wrong direction: expected A->B')
  const result: Record<'changed' | 'missing' | 'added', string[]> = {
    changed: [],
    missing: [],
    added: [],
  }
  for (const key of ['changed', 'missing', 'added'] as const) {
    const value = record[key]
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
      return fail(`${key} must be an array of component names`)
    for (let index = 1; index < value.length; index++) {
      if (compareName(value[index - 1], value[index]) >= 0)
        return fail(`${key} must be strictly sorted by component name without duplicates`)
    }
    result[key] = value as string[]
  }
  if (
    result.changed.length !== expected.changed.length ||
    result.changed.some((name, i) => name !== expected.changed[i])
  )
    return fail('changed list does not match the protected originals')
  if (
    result.missing.length !== expected.missing.length ||
    result.missing.some((name, i) => name !== expected.missing[i])
  )
    return fail('missing list does not match the protected originals (direction A->B)')
  if (
    result.added.length !== expected.added.length ||
    result.added.some((name, i) => name !== expected.added[i])
  )
    return fail('added list does not match the protected originals (direction A->B)')
  if (options.path === 'code-mode') {
    if (!driftDispatchProof(path.join(dir, 'observations'), sourceA.length, sourceB.length))
      return fail('missing complete inventory reads or duplicate/missing output dispatch')
    if (!codeModeRoute(rows, codeModeDriftWorkspaces, 'drift.json'))
      return fail('code-mode execution path is missing or invalid')
  } else {
    const problem = inventoryReads(rows, textA, textB)
    if (problem) return fail(problem)
  }
  return {
    pass: true,
    criterion,
    detail: 'ok',
    resultBytes: output.length,
  }
}

export interface DriftMultiCall {
  readonly callId: string
  readonly tool: string
  readonly request: number
  readonly delegated?: boolean
  readonly phase?: string
}

export interface DriftMultiEntry {
  readonly index?: number
  readonly toolCalls?: number
  readonly phase?: string
  readonly delegated?: boolean
}

// Verify the actual multi-call response is the drift workload itself, not just
// that some response happened to contain two calls: unique IDs, reads on both
// explicit targets, real completed results, no subtask/feedback mixing, and no
// extra or missing call rows. Wrong tools, duplicate IDs, missing results,
// mixed agents and polluted evidence all fail.
export function driftMultiCallSatisfied(
  calls: readonly DriftMultiCall[],
  rows: readonly ToolRow[],
  entries: readonly DriftMultiEntry[] | undefined,
): boolean {
  if (calls.length === 0 || rows.length === 0) return false
  if (
    calls.some(
      (call) => call.delegated === true || call.phase === 'feedback' || call.phase === 'review',
    )
  )
    return false
  if (
    (entries ?? []).some(
      (entry) => entry.delegated === true || entry.phase === 'feedback' || entry.phase === 'review',
    )
  )
    return false
  const callIds = new Set(calls.map((call) => call.callId))
  if (callIds.size !== calls.length) return false
  const rowIds = new Set(rows.map((row) => row.callId))
  if (rowIds.size !== rows.length) return false
  if (!calls.every((call) => rowIds.has(call.callId))) return false
  if (!rows.every((row) => callIds.has(row.callId))) return false
  const groups = new Map<number, DriftMultiCall[]>()
  for (const call of calls) {
    const list = groups.get(call.request) ?? []
    list.push(call)
    groups.set(call.request, list)
  }
  const multi = [...groups.entries()].filter(([, list]) => list.length > 1)
  if (multi.length !== 1) return false
  const [request, pair] = multi[0]
  if (pair.length !== 2) return false
  if (entries !== undefined) {
    const entry = entries.find((item) => item.index === request)
    if (!entry || entry.toolCalls !== 2) return false
  }
  if (!pair.every((call) => call.tool === 'read')) return false
  const targets = new Set<string>()
  for (const call of pair) {
    const row = rows.find((item) => item.callId === call.callId)
    if (!row || row.tool !== 'read' || row.status !== 'completed') return false
    const input = row.input
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return false
    const target = (input as Record<string, unknown>).target
    if (typeof target !== 'string' || target.length === 0) return false
    targets.add(target)
  }
  if (targets.size !== 2) return false
  if (!targets.has('ws:lab') || !targets.has('ws:mirror')) return false
  const latestRequest = Math.max(...calls.map((call) => call.request))
  if (latestRequest <= request) return false
  return true
}

export function parseSeed(value: string | undefined): number {
  if (value === undefined) return 1
  if (!/^\d+$/u.test(value)) throw new Error(`Invalid drift seed: ${value}`)
  const seed = Number(value)
  if (!Number.isSafeInteger(seed)) throw new Error(`Invalid drift seed: ${value}`)
  return seed
}
