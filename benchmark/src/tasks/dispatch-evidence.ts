import fs from 'node:fs'
import path from 'node:path'

import type { PairedArm } from '../runtime/config.ts'

interface Dispatch {
  readonly entry: PairedArm
  readonly method: string
  readonly target?: string
  readonly path?: string
  readonly server?: string
  readonly tool?: string
  readonly bytes?: number
  readonly ok: boolean
  readonly partial?: boolean
}

function dispatches(dir: string): Dispatch[] {
  const file = path.join(dir, 'dispatch.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Dispatch)
}

// Discovery and read-only inspection cannot substitute for the task's required calls.
const inspection = new Set([
  'tools',
  'describe',
  'fs.readdir',
  'fs.glob',
  'fs.grep',
  'mcp_ls',
  'mcp_tool_describe',
  'lsp_ls',
  'lsp_stat',
  'lsp_capabilities',
  'ws_stat',
])

function fileOf(event: Dispatch) {
  return event.path === undefined ? undefined : path.posix.normalize(event.path)
}

export function driftDispatchProof(dir: string, a: number, b: number): boolean {
  let lab = false
  let mirror = false
  let published = false
  for (const event of dispatches(dir)) {
    if (event.entry !== 'code-mode') continue
    if (event.target !== 'ws:lab' && event.target !== 'ws:mirror') return false
    if (event.method === 'fs.readFile') {
      if (!event.ok || fileOf(event) !== 'inventory.jsonl') continue
      if (event.target === 'ws:lab') lab ||= event.bytes === a
      else mirror ||= event.bytes === b
    } else if (event.method === 'fs.writeFile') {
      if (!lab || !mirror || published || !event.ok) return false
      if (event.target !== 'ws:lab' || fileOf(event) !== 'drift.json') return false
      published = true
    } else if (!inspection.has(event.method)) return false
  }
  return published
}

/** The independent service traces check exact arguments; host completions prove the route. */
export function semanticDispatchProof(
  dir: string,
  entry: PairedArm,
  expected: readonly { readonly path: string }[],
): boolean {
  const unread = entry === 'code-mode' ? new Set(expected.map((hit) => hit.path)) : undefined
  let diagnosed = false
  let referenced = false
  let owners = 0
  let published = false
  for (const event of dispatches(dir)) {
    if (event.entry !== entry) continue
    if (event.target !== 'ws:lab') {
      if (entry !== 'direct') return false
      continue
    }
    switch (event.method) {
      case 'lsp_diagnostics':
        diagnosed ||= event.ok
        break
      case 'lsp_references':
        referenced ||= event.ok
        break
      case 'fs.readFile':
        if (unread && event.ok && event.path) unread.delete(path.posix.normalize(event.path))
        break
      case 'mcp_tool_call':
        if (!event.ok || event.server !== 'owner' || event.tool !== 'owner') return false
        owners++
        break
      case 'write':
      case 'fs.writeFile':
        if (event.method !== (entry === 'direct' ? 'write' : 'fs.writeFile')) return false
        if (!diagnosed || !referenced || unread?.size || owners !== expected.length) return false
        if (published || !event.ok || fileOf(event) !== 'impact.json') return false
        published = true
        break
      default:
        if (entry === 'code-mode' && !inspection.has(event.method)) return false
    }
  }
  if (entry === 'bridge') return diagnosed && referenced && owners === expected.length
  return published && owners === expected.length
}

export function dispatchStats(dir: string, entry: PairedArm | undefined) {
  const all = dispatches(dir)
  if (!all.length) return null
  const calls = all.filter((r) => r.entry === entry)
  const writes = all.filter((r) => r.ok && (r.method === 'fs.writeFile' || r.method === 'write'))
  const files = new Set(writes.map((r) => `${r.target}:${r.path}`))
  return {
    innerCalls: entry === 'direct' ? 0 : calls.length,
    ownerCalls: calls.filter(
      (r) => r.method === 'mcp_tool_call' && r.server === 'owner' && r.tool === 'owner',
    ).length,
    referenceCalls: calls.filter((r) => r.method === 'lsp_references').length,
    partialCalls: calls.filter((r) => r.partial).length,
    // A shell may also write directly to its filesystem, outside the dispatch layer.
    successfulWrites: entry === 'bridge' ? null : writes.length,
    duplicateWrites: entry === 'bridge' ? null : writes.length - files.size,
  }
}
