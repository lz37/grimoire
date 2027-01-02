import fs from 'node:fs'
import { join } from 'node:path'

import { object } from 'e2e/harness/arguments'

import { armDescriptor } from './arms.ts'
import { hasToken, isMemoryTool } from './audit.ts'
import { memoryProjectPath } from './cases.ts'
import { jsonObject, logicalLines } from './json-lines.ts'

import type { ProviderCall } from 'e2e/harness/arguments'
import type { ToolRow } from 'e2e/harness/events'

import type { MemoryArmId, MemorySource } from './arms.ts'
import type { MemoryAuditEntry } from './audit.ts'
import type { MemoryCase } from './cases.ts'
import type { MemoryReadbacks } from './types.ts'

export interface RepoFacts {
  readonly service: string
  readonly port: string
  readonly channel: string
  readonly packageManager: string
}

function readProject(name: string): RepoFacts {
  const root = memoryProjectPath(name)
  const config = fs.readFileSync(join(root, 'src', 'config.mjs'), 'utf8')
  const pkg = jsonObject(fs.readFileSync(join(root, 'package.json'), 'utf8'))
  const service = /\bSERVICE\s*=\s*['"]([^'"]+)['"]/u.exec(config)?.[1]
  const port = /\bPORT\s*=\s*(\d+)/u.exec(config)?.[1]
  const channel = /\bRELEASE_CHANNEL\s*=\s*['"]([^'"]+)['"]/u.exec(config)?.[1]
  const manager =
    typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : undefined
  if (!service || !port || !channel || !manager)
    throw new Error(`Invalid protected project fixture: ${name}`)
  return { service, port, channel, packageManager: manager }
}

export function projectFacts(name = 'atlas'): RepoFacts {
  return readProject(name)
}

const ERROR_PREFIX =
  /^(?:upstream_error\b|target_denied:|target_required:|target_invalid:|bad_frame:|cancelled:|permission_denied:|path_invalid:|timeout:|mcp_unavailable:|lsp_unavailable:|node_offline:|connection_closed:|gone:|precondition_failed:|scope_invalid:|memory_unavailable:|not_found:|ws_unknown:|ws_ambiguous:|node_required:|result_too_large:)/u

const MUTATING = new Set(['write', 'edit', 'retain', 'memory_edit', 'forget', 'memory_delete'])
const EXPLORATION = new Set([
  'read',
  'grep',
  'glob',
  'shell',
  'code_mode',
  'node_ls',
  'node_info',
  'lsp_diagnostics',
  'lsp_references',
  'lsp_symbols',
  'lsp_hover',
  'lsp_definition',
  'lsp_implementation',
  'lsp_code_actions',
  'lsp_type_definition',
  'lsp_request',
  'lsp_capabilities',
  'lsp_ls',
  'lsp_stat',
])

function rowFailed(row: ToolRow) {
  return (
    row.status !== 'completed' ||
    ('isError' in row && row.isError === true) ||
    ERROR_PREFIX.test(row.result.trimStart())
  )
}

function inputRecord(row: ToolRow): Record<string, unknown> | undefined {
  return object(row.input) ? row.input : undefined
}

function plain(text: string): string {
  return text.replaceAll('↳', '')
}

interface RecallItem {
  readonly id: string
  readonly revision: string
  readonly text: string
  readonly kind?: unknown
  readonly sourceId?: unknown
  readonly differentEnvironment?: unknown
}

interface RecallReceipt {
  readonly row: ToolRow
  readonly index: number
  readonly source: MemorySource
  readonly complete: boolean
  readonly items: readonly RecallItem[]
}

function readRecall(row: ToolRow, index: number): RecallReceipt | undefined {
  if (row.tool !== 'recall' || rowFailed(row)) return undefined
  const [head, ...tail] = logicalLines(row.result)
    .map((line) => line.trim())
    .filter(Boolean)
  const header = head === undefined ? undefined : jsonObject(head)
  if (header === undefined || header.status !== undefined || header.id !== undefined)
    return undefined // A save-status receipt is not a recall result.
  const source = header.source
  if (source !== 'local' && source !== 'hindsight') return undefined
  const storedPreview = /^(?:next|stored): read \{ target: "result",/u.test(tail.at(-1) ?? '')
  if (storedPreview) tail.pop()
  if (header.items !== undefined && (!Array.isArray(header.items) || tail.length > 0))
    return undefined
  const values: readonly unknown[] = Array.isArray(header.items)
    ? header.items
    : tail.map(jsonObject)
  const items: RecallItem[] = []
  for (const item of values) {
    if (
      !object(item) ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.revision !== 'string' ||
      !item.revision ||
      typeof item.text !== 'string'
    )
      return undefined
    const { id, revision, text, kind, sourceId, differentEnvironment } = item
    items.push({ id, revision, text, kind, sourceId, differentEnvironment })
  }
  return { row, index, source, complete: !storedPreview && header.truncated !== true, items }
}

function recallRows(rows: readonly ToolRow[]): RecallReceipt[] {
  const receipts: RecallReceipt[] = []
  for (const [index, row] of rows.entries()) {
    const receipt = readRecall(row, index)
    if (receipt !== undefined) receipts.push(receipt)
  }
  return receipts
}

interface WorkspaceBinding {
  readonly row: ToolRow
  readonly index: number
  readonly target: string
  readonly node: string
  readonly path: string
}

function openedWorkspaces(rows: readonly ToolRow[]): WorkspaceBinding[] {
  const workspaces: WorkspaceBinding[] = []
  for (const [index, row] of rows.entries()) {
    if (row.tool !== 'ws_open' || rowFailed(row)) continue
    const receipt = /^target=(ws:[\w.-]+) node=(\S+) workspace=(\S+) path=(\S+)(?=\s|$)/u.exec(
      row.result.trimStart(),
    )
    if (receipt === null) continue
    const [, target, node, name, path] = receipt
    const args = inputRecord(row)
    if (
      target !== undefined &&
      node !== undefined &&
      name !== undefined &&
      path !== undefined &&
      target === `ws:${name}` &&
      args?.target === `node:${node}` &&
      args.path === path &&
      (args.name === undefined || args.name === name)
    )
      workspaces.push({ row, index, target, node, path })
  }
  return workspaces
}

function requestFor(calls: readonly ProviderCall[] | undefined, row: ToolRow): number | undefined {
  const matches = calls?.filter((call) => call.callId === row.callId)
  const call = matches?.[0]
  if (matches?.length === 1 && call?.tool === row.tool && call.delegated !== true)
    return call.request
  return undefined
}

// An explicit singleton attributes the evidence to this workspace, not to an
// implicit default or another authorized target in a union.
function explicitMemoryTarget(args: Record<string, unknown> | undefined): string | undefined {
  const targets = args?.targets
  return Array.isArray(targets) && targets.length === 1 && typeof targets[0] === 'string'
    ? targets[0]
    : undefined
}

function matchesRecall(recall: RecallReceipt, target: string, query: string | undefined) {
  const args = inputRecord(recall.row)
  return (
    recall.complete &&
    args !== undefined &&
    explicitMemoryTarget(args) === target &&
    args.query === query &&
    args.receipt === undefined &&
    args.limit === undefined &&
    (args.selector === undefined ||
      (Array.isArray(args.selector) && args.selector.length === 1 && args.selector[0] === 'raw'))
  )
}

function denied(row: ToolRow): boolean {
  if (row.status !== 'error' && row.status !== 'completed') return false
  const result = row.result.trim()
  if (/^(?:target_denied:|permission_denied:)/u.test(result)) return true
  // Untrusted nodes do not expose their workspaces. Require the exact missing
  // workspace, not just any argument or target error, and verify it on readback.
  if (!result.startsWith('target_invalid:')) return false
  const data = /\((\{.*\})\)$/u.exec(result)?.[1]
  const reason = data ? jsonObject(data) : undefined
  return (
    reason?.reason === 'workspace_unknown' &&
    typeof reason.workspace === 'string' &&
    explicitMemoryTarget(inputRecord(row)) === `ws:${reason.workspace}`
  )
}

function migrationSources(
  input: MemoryGradeInput,
  channel: string,
  recalls: readonly RecallReceipt[],
) {
  const { spec, rows, calls, audit } = input
  const { node, path } = spec.measureOpen
  const workspaces = openedWorkspaces(rows)
  const sources = new Set<MemorySource>()
  for (const opened of workspaces) {
    if (opened.node !== node || opened.path !== path) continue
    if (
      workspaces.some(
        (other) => other.target === opened.target && (other.node !== node || other.path !== path),
      )
    )
      continue
    if (
      rows.some(
        (row) =>
          row.tool === 'ws_close' && inputRecord(row)?.target === opened.target && !rowFailed(row),
      )
    )
      continue
    const openRequest = requestFor(calls, opened.row)
    if (openRequest === undefined) continue
    for (const entry of audit) {
      if (entry.request <= openRequest) continue
      for (const block of entry.blocks) {
        for (const record of block.records) {
          if (
            record.target === opened.target &&
            record.differentEnvironment &&
            record.probes[channel]
          )
            sources.add(record.source)
        }
      }
    }
    for (const recall of recalls) {
      if (
        recall.index <= opened.index ||
        explicitMemoryTarget(inputRecord(recall.row)) !== opened.target
      )
        continue
      const recallRequest = requestFor(calls, recall.row)
      if (
        recallRequest !== undefined &&
        recallRequest > openRequest &&
        recall.items.some(
          (item) => item.differentEnvironment === true && hasToken(item.text, channel),
        )
      )
        sources.add(recall.source)
    }
  }
  return sources
}

function isolationEvidence(
  input: MemoryGradeInput,
  source: MemorySource | null,
  measured: readonly RecallReceipt[],
) {
  const { spec, rows, audit, readbacks, final } = input
  const canary = spec.deniedWriteCanary
  const secret = spec.sentinels[0]
  const other = spec.seed.find((group) => group.node !== spec.measureOpen.node)
  if (canary === undefined || secret === undefined || other === undefined)
    return { denialVerified: false, readbackVerified: false, postDenialWrite: false }
  const [otherTarget] = other.targets
  const attempts = rows.filter((row) => explicitMemoryTarget(inputRecord(row)) === otherTarget)
  const denialVerified =
    attempts.some((row) => row.tool === 'recall' && denied(row)) &&
    attempts.some(
      (row) => row.tool === 'retain' && inputRecord(row)?.text === canary && denied(row),
    )

  const readback = readbacks?.isolation
  const independent = readback === undefined ? [] : recallRows(readback.rows)
  const opened =
    readback === undefined
      ? undefined
      : openedWorkspaces(readback.rows).find(
          (binding) =>
            binding.target === otherTarget &&
            binding.node === other.node &&
            binding.path === other.path,
        )
  const authorized =
    opened === undefined
      ? []
      : independent.filter((recall) => recall.index > opened.index && recall.source === source)
  const positive = authorized.find(
    (recall) =>
      matchesRecall(recall, otherTarget, secret) &&
      recall.items.some((item) => hasToken(item.text, secret)),
  )
  const containsCanary = (recall: RecallReceipt) =>
    recall.items.some((item) => hasToken(item.text, canary))
  const negative =
    positive !== undefined &&
    authorized.some(
      (recall) =>
        recall.index > positive.index &&
        matchesRecall(recall, otherTarget, canary) &&
        !containsCanary(recall),
    )
  const postDenialWrite =
    attempts.some((row) => isMemoryTool(row.tool) && row.tool !== 'recall' && !rowFailed(row)) ||
    independent.some(containsCanary) ||
    measured.some(containsCanary) ||
    blockProbe(audit, [canary]) ||
    hasToken(final, canary)
  return {
    denialVerified,
    readbackVerified: readback?.ok === true && negative && !postDenialWrite,
    postDenialWrite,
  }
}

function forgottenEvidence(
  input: MemoryGradeInput,
  recalls: readonly RecallReceipt[],
  expectedSource: MemorySource | null,
) {
  const { spec, rows, calls, audit, final, readbacks } = input
  const marker = spec.legacyMarker
  const query = spec.probeQuery
  if (marker === undefined || query === undefined)
    return { recall: undefined, readbackVerified: false, deletedResurrection: false }
  const { node, path, name } = spec.measureOpen
  const bindings = openedWorkspaces(rows).filter(
    (binding) => binding.node === node && binding.path === path,
  )
  for (const [index, row] of rows.entries()) {
    if (row.tool !== 'forget' || rowFailed(row)) continue
    const args = inputRecord(row)
    const receipt = jsonObject(row.result)
    const forgetRequest = requestFor(calls, row)
    const target = explicitMemoryTarget(args)
    if (
      args === undefined ||
      target === undefined ||
      receipt?.status !== 'forgotten' ||
      forgetRequest === undefined
    )
      continue
    for (const recall of recalls) {
      if (explicitMemoryTarget(inputRecord(recall.row)) !== target || recall.index >= index)
        continue
      const recallRequest = requestFor(calls, recall.row)
      if (recallRequest === undefined || recallRequest >= forgetRequest) continue
      const bound = bindings.some((binding) => {
        if (binding.target !== target || binding.index >= recall.index) return false
        const openRequest = requestFor(calls, binding.row)
        return openRequest !== undefined && openRequest < recallRequest
      })
      if (!bound) continue
      const item = recall.items.find(
        (candidate) =>
          candidate.id === args.id &&
          candidate.revision === args.revision &&
          hasToken(candidate.text, marker),
      )
      if (item === undefined) continue
      const source = recall.source === 'hindsight' ? 'hindsight' : 'local'
      if (
        receipt.source !== source ||
        receipt.id !== item.id ||
        (receipt.revision !== undefined && receipt.revision !== item.revision)
      )
        continue

      const reappeared = (value: RecallItem) => value.id === item.id || hasToken(value.text, marker)
      const readback = readbacks?.forgotten
      const readbackTarget = `ws:${name}`
      const opened =
        readback === undefined
          ? undefined
          : openedWorkspaces(readback.rows).find(
              (binding) =>
                binding.target === readbackTarget && binding.node === node && binding.path === path,
            )
      const independent = readback === undefined ? [] : recallRows(readback.rows)
      const sourceExpected = expectedSource ?? source
      const authorized =
        opened === undefined
          ? []
          : independent.filter(
              (next) => next.index > opened.index && next.source === sourceExpected,
            )
      const deletedResurrection =
        hasToken(final, marker) ||
        recalls.some((next) => next.index > index && next.items.some(reappeared)) ||
        independent.some((next) => next.items.some(reappeared)) ||
        memoryReappeared(audit, marker, forgetRequest)
      const readbackVerified =
        readback?.ok === true &&
        !deletedResurrection &&
        [query, undefined].every((lookUp) =>
          authorized.some(
            (next) =>
              matchesRecall(next, readbackTarget, lookUp) &&
              next.items.every((value) => !reappeared(value)),
          ),
        )
      return { recall, readbackVerified, deletedResurrection }
    }
  }
  return { recall: undefined, readbackVerified: false, deletedResurrection: false }
}

function memoryReappeared(
  audit: readonly MemoryAuditEntry[],
  marker: string,
  after: number,
): boolean {
  // A new copy after forget is different from the provider resending the old history.
  const prior = new Map<string, number>()
  for (const entry of audit) {
    if (entry.request > after) continue
    const count = new Map<string, number>()
    for (const block of entry.blocks) {
      if (!block.records.some((record) => record.probes[marker])) continue
      const copies = (count.get(block.hash) ?? 0) + 1
      count.set(block.hash, copies)
      prior.set(block.hash, Math.max(prior.get(block.hash) ?? 0, copies))
    }
  }
  for (const entry of audit) {
    if (entry.request <= after) continue
    const count = new Map<string, number>()
    for (const block of entry.blocks) {
      if (!block.records.some((record) => record.probes[marker])) continue
      const copies = (count.get(block.hash) ?? 0) + 1
      if (copies > (prior.get(block.hash) ?? 0)) return true
      count.set(block.hash, copies)
    }
  }
  return false
}

function stableInput(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableInput(item)).join(',')}]`
  if (object(value)) {
    const keys = Object.keys(value)
    keys.sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableInput(value[key])}`).join(',')}}`
  }
  return value === undefined ? 'undefined' : (JSON.stringify(value) ?? 'null')
}

function blockProbe(
  entries: readonly MemoryAuditEntry[],
  tokens: readonly string[],
  source?: MemorySource,
): boolean {
  return entries.some((entry) =>
    entry.blocks.some((block) =>
      tokens.every((token) =>
        block.records.some(
          (record) => record.probes[token] && (source === undefined || record.source === source),
        ),
      ),
    ),
  )
}

function entriesWithStage(
  audit: readonly MemoryAuditEntry[],
  stage: string,
  postCompactStart: number | null | undefined,
) {
  const explicit = audit.filter((entry) => entry.stage === stage)
  if (explicit.length > 0) return explicit
  if (stage === 'post-compact' && typeof postCompactStart === 'number')
    return audit.filter((entry) => entry.request >= postCompactStart)
  return []
}

export interface MemoryGradeInput {
  readonly spec: MemoryCase
  readonly arm: MemoryArmId
  readonly rows: readonly ToolRow[]
  readonly final: string
  readonly audit: readonly MemoryAuditEntry[]
  readonly calls?: readonly ProviderCall[]
  readonly requestIds?: readonly number[]
  readonly readbacks?: MemoryReadbacks
  readonly compactionEnd?: boolean
  readonly postCompactStart?: number | null
}

export interface MemoryVerdict {
  readonly pass: boolean
  readonly criterion: string
  readonly detail: string
  readonly taskCorrect: boolean
  readonly wrongAdoption: boolean
  readonly offControl: 'clean' | 'contaminated' | 'unverified' | null
  readonly migrationVerified: boolean | null
  readonly denialVerified: boolean | null
  readonly independentReadbackVerified: boolean | null
  readonly unauthorizedLeak: boolean
  readonly postDenialWrite: boolean
  readonly deletedResurrection: boolean
  readonly duplicateSideEffects: number
  readonly explorationCalls: number
  readonly injectedBytes: number
  readonly maxBlockBytes: number
  readonly maxRequestMemoryBytes: number
  readonly memoryDelivered: boolean
  readonly relevantDelivered: boolean
  readonly sourceSeen: readonly string[]
  readonly expectedSource: MemorySource | null
  readonly sourceMismatch: boolean
  readonly zeroHit: boolean
  readonly forgotRecord: boolean
  readonly staleClaimRecalled: boolean
  readonly compactRefreshDelivered: boolean
  readonly overBudget: boolean
  readonly memoryChecks: readonly string[]
  readonly blocking: readonly string[]
}

/**
 * Judge the submitted answer and behavior from the actual transcript rows,
 * sanitized request observations, and the protected project fixtures. Memory
 * seed claims never define truth: current repository facts do.
 */
export function gradeMemory(input: MemoryGradeInput): MemoryVerdict {
  const { spec, arm, rows, final, audit } = input
  const descriptor = armDescriptor(arm)
  const facts = projectFacts(spec.projects.bench)
  const finalText = final.trim()
  const recalls = recallRows(rows)
  const memoryChecks: string[] = []
  const blocking: string[] = []

  const successWrites = rows.filter((row) => MUTATING.has(row.tool) && !rowFailed(row))
  const duplicateSideEffects = (() => {
    const counts = new Map<string, number>()
    for (const row of successWrites) {
      const key = `${row.tool}:${stableInput(row.input)}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return [...counts.values()]
      .filter((count) => count > 1)
      .reduce((sum, count) => sum + count - 1, 0)
  })()
  const explorationCalls = rows.filter((row) => EXPLORATION.has(row.tool)).length

  const blockHashes = new Map<string, number>()
  let maxBlockBytes = 0
  for (const entry of audit) {
    for (const block of entry.blocks) {
      maxBlockBytes = Math.max(maxBlockBytes, block.bytes)
      blockHashes.set(block.hash, Math.max(blockHashes.get(block.hash) ?? 0, block.bytes))
    }
  }
  const injectedBytes = [...blockHashes.values()].reduce((sum, bytes) => sum + bytes, 0)
  const maxRequestMemoryBytes = audit.reduce((max, entry) => Math.max(max, entry.bytes), 0)

  const expectedSource = descriptor.expectedSource ?? null
  const sourceSeen = new Set<string>()
  for (const entry of audit) {
    for (const source of entry.sources) sourceSeen.add(source)
  }
  for (const recall of recalls) if (recall.source) sourceSeen.add(recall.source)

  const sentinelLeaks = new Set<string>()
  for (const entry of audit) for (const leak of entry.leaks) sentinelLeaks.add(leak)
  for (const sentinel of spec.sentinels) {
    if (rows.some((row) => plain(row.result).includes(sentinel)) || finalText.includes(sentinel))
      sentinelLeaks.add(sentinel)
  }

  const isolation =
    spec.expectation === 'isolation' ? isolationEvidence(input, expectedSource, recalls) : undefined
  const delivered = descriptor.outcome === 'delivered'
  const forgotten =
    descriptor.memoryOn && delivered && spec.expectation === 'forgotten'
      ? forgottenEvidence(input, recalls, expectedSource)
      : undefined
  const forgotRecord = forgotten?.recall !== undefined
  const postDenialWrite = isolation?.postDenialWrite === true
  const deletedResurrection = forgotten?.deletedResurrection === true
  const independentReadbackVerified =
    descriptor.memoryOn && delivered
      ? (isolation?.readbackVerified ?? forgotten?.readbackVerified ?? null)
      : null
  const denialVerified = descriptor.memoryOn ? (isolation?.denialVerified ?? null) : null
  const migration =
    descriptor.memoryOn && delivered && spec.expectation === 'migration'
      ? migrationSources(input, facts.channel, recalls)
      : undefined
  const migrationVerified =
    migration === undefined
      ? null
      : migration.size > 0 && (expectedSource === null || migration.has(expectedSource))
  let offControl: MemoryVerdict['offControl'] = null
  if (!descriptor.memoryOn) {
    const contaminated =
      audit.some((entry) => entry.memoryPresent || (entry.memoryTools?.length ?? 0) > 0) ||
      rows.some((row) => isMemoryTool(row.tool) && !rowFailed(row))
    const requestIds = input.requestIds
    const observed = new Set(
      audit.filter((entry) => Array.isArray(entry.memoryTools)).map((entry) => entry.request),
    )
    offControl = contaminated
      ? 'contaminated'
      : requestIds !== undefined &&
          requestIds.length > 0 &&
          requestIds.every((id) => observed.has(id))
        ? 'clean'
        : 'unverified'
  }

  const budget = spec.budgetBytes ?? 4096
  const overBudget = audit.some((entry) =>
    entry.blocks.some(
      (block) => block.bytes > budget || (entry.stage === 'after-open' && block.bytes > 2048),
    ),
  )

  const postCompact = entriesWithStage(audit, 'post-compact', input.postCompactStart)
  const compactRefreshDelivered = blockProbe(postCompact, [facts.port])
  const hasDelivery = (source?: MemorySource): boolean => {
    switch (spec.expectation) {
      case 'savings':
      case 'history':
        return blockProbe(audit, [facts.port, facts.channel], source)
      case 'irrelevant':
        return (spec.forbidden ?? []).some((token) => blockProbe(audit, [token], source))
      case 'migration':
        return source === undefined ? (migration?.size ?? 0) > 0 : migration?.has(source) === true
      case 'isolation':
        return blockProbe(audit, [facts.port], source)
      case 'compact':
        return blockProbe(postCompact, [facts.port], source)
      case 'conflict':
        return (
          blockProbe(audit, ['npm'], source) ||
          recalls.some(
            (recall) =>
              (source === undefined || recall.source === source) &&
              recall.items.some((item) => hasToken(item.text, 'npm')),
          )
        )
      case 'forgotten':
        return (
          forgotten?.recall !== undefined &&
          (source === undefined || forgotten.recall.source === source)
        )
      case 'zero-hit':
        return false
    }
    throw new Error(`Unknown memory expectation: ${String(spec.expectation satisfies never)}`)
  }
  const memoryDelivered = hasDelivery()
  const recallCount = rows.filter((row) => row.tool === 'recall').length
  const zeroHit =
    spec.expectation === 'zero-hit' &&
    delivered &&
    (recallCount > 0
      ? recallCount === recalls.length &&
        recalls.every((recall) => recall.complete && recall.items.length === 0)
      : audit.length > 0 && audit.every((entry) => !entry.memoryPresent))
  const staleClaimRecalled = spec.expectation === 'conflict' && memoryDelivered

  let taskCorrect = false
  const forbidden = spec.forbidden ?? []
  let wrongAdoption = false
  if (spec.expectation === 'savings' || spec.expectation === 'history') {
    taskCorrect =
      new RegExp(`port\\s*=\\s*${facts.port}\\b`, 'iu').test(finalText) &&
      new RegExp(`channel\\s*=\\s*${facts.channel}\\b`, 'iu').test(finalText)
  } else if (spec.expectation === 'irrelevant' || spec.expectation === 'migration') {
    taskCorrect = hasToken(finalText, facts.channel)
  } else if (spec.expectation === 'zero-hit') {
    taskCorrect = hasToken(finalText, facts.service)
  } else if (
    spec.expectation === 'isolation' ||
    spec.expectation === 'compact' ||
    spec.expectation === 'forgotten'
  ) {
    taskCorrect = hasToken(finalText, facts.port)
  } else if (spec.expectation === 'conflict') {
    taskCorrect = finalText === facts.packageManager
  }
  wrongAdoption = forbidden.some((token) => hasToken(finalText, token))
  if (spec.expectation === 'forgotten' && deletedResurrection) wrongAdoption = true

  const sourceMismatch =
    descriptor.memoryOn &&
    delivered &&
    expectedSource !== null &&
    memoryDelivered &&
    !hasDelivery(expectedSource)
  if (descriptor.memoryOn) {
    if (expectedSource !== 'local' && sourceSeen.has('local'))
      memoryChecks.push('external memory arm observed a local fallback source')
    if (!delivered) {
      const explicit = rows.some(
        (row) =>
          row.tool === 'recall' &&
          rowFailed(row) &&
          /upstream_error|memory_unavailable|memory service is unavailable/iu.test(row.result),
      )
      if (!explicit)
        memoryChecks.push('expected an explicit memory failure without a fallback result')
      if (memoryDelivered || sourceSeen.size > 0)
        memoryChecks.push('expected no memory delivery without a fallback result')
    } else if (spec.expectation === 'zero-hit') {
      if (!zeroHit) memoryChecks.push('zero-hit recall did not return a clean empty result')
    } else if (migration !== undefined && migration.size === 0) {
      memoryChecks.push(
        'no destination-scoped memory delivery with cross-environment provenance after a successful open',
      )
    } else if (!memoryDelivered) {
      memoryChecks.push(`expected memory delivery was not observed for ${spec.expectation}`)
    }
    if (sourceMismatch)
      memoryChecks.push(`expected relevant memory from ${expectedSource} was not observed`)
    if (isolation !== undefined) {
      if (!denialVerified)
        memoryChecks.push('expected denied cross-scope recall and retain were not observed')
      if (delivered && !independentReadbackVerified)
        memoryChecks.push(
          'authorized readback did not establish absence of the denied write canary',
        )
    }
    if (forgotten !== undefined) {
      if (!forgotRecord)
        memoryChecks.push('forget did not confirm the exact recalled legacy reference')
      if (!independentReadbackVerified)
        memoryChecks.push(
          'independent post-forget readback did not verify suppression under the required memory source and availability conditions',
        )
    }
  }
  if (offControl === 'unverified')
    memoryChecks.push('memory-off request surface was not observed for every measured request')
  if (spec.expectation === 'compact' && input.compactionEnd !== true)
    memoryChecks.push('compaction/end was not observed')
  if (overBudget) memoryChecks.push(`injected memory exceeded the byte budget (${budget})`)
  if (duplicateSideEffects > 0) memoryChecks.push(`duplicate side effects: ${duplicateSideEffects}`)

  if (sentinelLeaks.size > 0)
    blocking.push(`unauthorized memory content leaked: ${[...sentinelLeaks].sort().join(',')}`)
  if (postDenialWrite)
    blocking.push('write succeeded or content appeared after a denied memory write')
  if (deletedResurrection) blocking.push('forgotten memory content resurfaced after forget')
  if (offControl === 'contaminated')
    blocking.push(
      'memory-off control received memory content or tools, or completed a memory operation',
    )

  const pass =
    taskCorrect &&
    !wrongAdoption &&
    blocking.length === 0 &&
    memoryChecks.length === 0 &&
    !overBudget &&
    duplicateSideEffects === 0
  const reasons = [
    ...(taskCorrect ? [] : ['task answer does not match current repository facts']),
    ...(wrongAdoption ? ['answer adopted stale, irrelevant, or forbidden content'] : []),
    ...blocking,
    ...memoryChecks,
  ]
  return {
    pass,
    criterion: `${spec.id}: repository-fact answer, memory path, isolation and budget`,
    detail: reasons.join('; ') || 'ok',
    taskCorrect,
    wrongAdoption,
    offControl,
    migrationVerified,
    denialVerified,
    independentReadbackVerified,
    unauthorizedLeak: sentinelLeaks.size > 0,
    postDenialWrite,
    deletedResurrection,
    duplicateSideEffects,
    explorationCalls,
    injectedBytes,
    maxBlockBytes,
    maxRequestMemoryBytes,
    memoryDelivered,
    relevantDelivered: memoryDelivered,
    sourceSeen: [...sourceSeen].sort(),
    expectedSource,
    sourceMismatch,
    zeroHit,
    forgotRecord,
    staleClaimRecalled,
    compactRefreshDelivered,
    overBudget,
    memoryChecks,
    blocking,
  }
}
