import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, assert } from 'vitest'

import { createMemoryService } from '#legendlore/index'

import { FEATURES, list, loopback, reply } from './http-fixture.js'

import type { ServerResponse } from 'node:http'

import type { LegendContext, MemoryResult, MemoryService } from '#legendlore/index'

import type { Request } from './http-fixture.js'

export const BANKS = '/v1/default/banks'
export const LEGACY_BANK = 'test-bank'
export const REVISION = '2026-06-04T10:01:02.123450+00:00'
export const REFRESHED = '2026-06-04T10:01:03.123450+00:00'

export type TestSource = { id: string; revision: string }
export type TestFact = {
  id: string
  text: string
  fact_type: 'world' | 'experience' | 'observation'
  document_id?: string
  metadata?: Record<string, string>
  tags: string[]
  state: 'valid' | 'invalidated'
  updated_at: string
  mentioned_at?: string
  edited_at?: string
  invalidated_at?: string
  source_memory_ids?: string[]
}
export function rankedHit(row: TestFact) {
  return {
    id: row.id,
    text: row.text,
    type: row.fact_type,
    document_id: row.document_id,
    metadata: row.metadata,
    tags: row.tags,
    mentioned_at: row.mentioned_at,
    source_fact_ids: row.fact_type === 'observation' ? (row.source_memory_ids ?? []) : undefined,
  }
}

export type TestBank = {
  name: string
  facts: Map<string, TestFact>
  operations: Set<string>
  mission?: string
  config?: Record<string, unknown>
}

export interface OpenConfig {
  apiKey?: string
  timeoutMs?: number
  namespace?: string
  writer?: string
  sourceKey?: string
  recallCacheMs?: number
  mentalModelsCacheMs?: number
  autoRecall?: {
    budget?: 'low' | 'mid' | 'high'
    maxTokens?: number
    rerank?: { prune?: boolean; dedup?: boolean }
  }
}

export interface HindsightFixture {
  url: string
  requests: Request[]
  close: () => Promise<void>
  open: (path: string, config?: OpenConfig) => MemoryService
  banks: Map<string, TestBank>
  controls: {
    before?: (request: Request, response: ServerResponse) => boolean
    loseRetain?: boolean
    failDelete?: boolean
  }
  retained: Array<{ bankId: string; sourceId: string; operationId: string }>
  deleted: string[]
  bank: (name: string) => TestBank
}

export function bank(name: string): TestBank {
  return { name, facts: new Map(), operations: new Set() }
}

function matchesTags(
  rowTags: readonly string[],
  query: readonly string[],
  match: string | undefined,
): boolean {
  if (match === undefined) {
    if (query.length === 0) return true
    return rowTags.length === 0 || rowTags.some((tag) => query.includes(tag))
  }
  if (match === 'exact') {
    if (rowTags.length === 0) return false
    const unique = new Set(rowTags)
    return unique.size === query.length && query.every((tag) => unique.has(tag))
  }
  const strict = match === 'any_strict' || match === 'all_strict'
  if (rowTags.length === 0) return !strict
  if (query.length === 0) return false
  if (match === 'all' || match === 'all_strict') return query.every((tag) => rowTags.includes(tag))
  return query.some((tag) => rowTags.includes(tag))
}

const resources: Array<() => void | Promise<void>> = []
afterEach(async () => {
  const pending = resources.splice(0)
  pending.reverse()
  for (const close of pending) {
    // oxlint-disable-next-line no-await-in-loop -- Close stores and listener before deleting fixtures.
    await close()
  }
})

export function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'legend-owned-bank-'))
  resources.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export function context(overrides: Partial<LegendContext> = {}): LegendContext {
  return {
    space: 'project:/github.com/team/app',
    binding: 'left-machine/work/private-project',
    canWrite: true,
    signal: new AbortController().signal,
    check: () => {},
    verify: async () => {},
    ...overrides,
  }
}

export function receipt(result: MemoryResult): TestSource {
  assert(result.id && result.revision, 'expected a memory receipt')
  return { id: result.id, revision: result.revision }
}

function field(input: unknown, key: string): unknown {
  return input !== null && typeof input === 'object' && key in input
    ? Reflect.get(input, key)
    : undefined
}

export async function fixture(
  defaults: { observations?: boolean } = {},
): Promise<HindsightFixture> {
  const banks = new Map([[LEGACY_BANK, bank(LEGACY_BANK)]])
  const retained: Array<{ bankId: string; sourceId: string; operationId: string }> = []
  const deleted: string[] = []
  const controls: {
    before?: (request: Request, response: ServerResponse) => boolean
    loseRetain?: boolean
    failDelete?: boolean
  } = {}
  const http = await loopback(
    (req, res) => {
      if (controls.before?.(req, res)) return
      const [, named, route = ''] =
        /^\/v1\/default\/banks\/([^/]+)(.*)$/u.exec(req.url.pathname) ?? []
      const bankId = named
      const entry = bankId === undefined ? undefined : banks.get(bankId)
      if (req.method === 'PUT' && !route && bankId !== undefined) {
        const name = field(req.body, 'name')
        assert(name === undefined || name === null || typeof name === 'string')
        const mission = field(req.body, 'mission')
        assert(mission === undefined || mission === null || typeof mission === 'string')
        const value = entry ?? bank(typeof name === 'string' && name !== '' ? name : bankId)
        if (typeof name === 'string') value.name = name
        if (typeof mission === 'string') value.mission = mission
        banks.set(bankId, value)
        reply(res, { bank_id: bankId, name: value.name })
        return
      }
      if (!entry) {
        reply(res, {}, 404)
        return
      }
      if (req.method === 'GET' && route === '/config') {
        reply(res, {
          bank_id: bankId,
          config: entry.config ?? { store_document_text: true },
          overrides: {},
        })
        return
      }
      const tags = req.url.searchParams.getAll('tags')
      const bodyTags = field(req.body, 'tags')
      if (Array.isArray(bodyTags)) tags.push(...bodyTags)
      const match = req.url.searchParams.get('tags_match') ?? field(req.body, 'tags_match')
      const scoped = () =>
        [...entry.facts.values()].filter((row) =>
          matchesTags(row.tags, tags, typeof match === 'string' ? match : undefined),
        )
      if (req.method === 'POST' && route === '/memories') {
        const operationId = field(req.body, 'operation_id')
        const items = field(req.body, 'items')
        assert(typeof operationId === 'string' && Array.isArray(items) && items.length === 1)
        const input: unknown = items[0]
        const sourceId = field(input, 'document_id')
        const rawMetadata = field(input, 'metadata')
        let metadata: Record<string, string> | undefined
        if (rawMetadata !== undefined && rawMetadata !== null) {
          assert(typeof rawMetadata === 'object' && !Array.isArray(rawMetadata))
          metadata = {}
          for (const [key, value] of Object.entries(rawMetadata)) {
            assert(typeof value === 'string')
            metadata[key] = value
          }
        }
        const content = field(input, 'content')
        const inputTags = field(input, 'tags')
        assert(typeof sourceId === 'string' && typeof content === 'string')
        assert(
          Array.isArray(inputTags) &&
            inputTags.length > 0 &&
            inputTags.every((tag) => typeof tag === 'string'),
        )
        const fact: TestFact = {
          id: randomUUID(),
          text: content,
          fact_type: 'world',
          document_id: sourceId,
          ...(metadata === undefined ? {} : { metadata }),
          tags: [...inputTags],
          state: 'valid',
          updated_at: REVISION,
          mentioned_at: REVISION,
        }
        entry.facts.set(fact.id, fact)
        entry.operations.add(operationId)
        retained.push({ bankId: bankId ?? '', sourceId, operationId })
        if (controls.loseRetain) {
          controls.loseRetain = false
          res.destroy()
        } else {
          reply(res, {
            success: true,
            bank_id: bankId,
            async: true,
            items_count: 1,
            operation_id: operationId,
          })
        }
        return
      }
      if (req.method === 'POST' && route === '/memories/recall') {
        const results = []
        for (const row of scoped()) {
          if (row.state !== 'valid') continue
          results.push(rankedHit(row))
        }
        reply(res, { results })
        return
      }
      if (req.method === 'GET' && route === '/memories/list') {
        const state = req.url.searchParams.get('state')
        const id = req.url.searchParams.get('document_id')
        list(
          req,
          res,
          scoped().filter((row) => row.state === state && (id === null || row.document_id === id)),
        )
        return
      }
      if (req.method === 'GET' && route.startsWith('/operations/')) {
        const operationId = route.slice('/operations/'.length)
        reply(res, {
          operation_id: operationId,
          operation_type: 'retain',
          status: entry.operations.has(operationId) ? 'completed' : 'not_found',
        })
        return
      }
      if (req.method === 'GET' && route === '/documents') {
        const q = req.url.searchParams.get('q')
        const documents = new Map<
          string,
          {
            id: string
            bank_id: string
            tags: string[]
            document_metadata: Record<string, string>
            memory_unit_count: number
          }
        >()
        for (const fact of scoped()) {
          if (fact.document_id === undefined || fact.fact_type === 'observation') continue
          if (q !== null && fact.document_id !== q) continue
          const doc = documents.get(fact.document_id) ?? {
            id: fact.document_id,
            bank_id: bankId ?? '',
            tags: fact.tags,
            document_metadata: fact.metadata ?? {},
            memory_unit_count: 0,
          }
          if (fact.state === 'valid') doc.memory_unit_count++
          documents.set(fact.document_id, doc)
        }
        list(req, res, [...documents.values()])
        return
      }
      if (req.method === 'DELETE' && route.startsWith('/documents/')) {
        if (controls.failDelete) {
          reply(res, {}, 503)
          return
        }
        const id = route.slice('/documents/'.length)
        let removed = 0
        for (const fact of entry.facts.values()) {
          if (fact.document_id === id && entry.facts.delete(fact.id)) removed++
        }
        deleted.push(id)
        reply(res, { success: true, document_id: id, memory_units_deleted: removed })
        return
      }
      if (req.method === 'PATCH' && route.startsWith('/memories/')) {
        const fact = entry.facts.get(route.slice('/memories/'.length))
        assert(fact !== undefined)
        const edit = field(req.body, 'text')
        if (typeof edit === 'string') {
          fact.text = edit
          fact.updated_at = REFRESHED
          fact.edited_at = REFRESHED
        } else {
          assert(field(req.body, 'state') === 'invalidated')
          fact.state = 'invalidated'
          fact.invalidated_at = REFRESHED
        }
        reply(res, { ...fact, type: fact.fact_type })
        return
      }
      if (req.method === 'GET' && (route === '/directives' || route === '/mental-models')) {
        list(req, res, [])
        return
      }
      reply(res, {}, 404)
    },
    undefined,
    () => ({ ...FEATURES, observations: defaults.observations ?? true }),
  )
  resources.push(http.close)
  const open = (path: string, config: OpenConfig = {}): MemoryService => {
    const {
      apiKey,
      timeoutMs,
      namespace,
      writer,
      sourceKey,
      recallCacheMs,
      mentalModelsCacheMs,
      autoRecall,
    } = config
    const service = createMemoryService(path, {
      provider: 'hindsight',
      options: {
        url: http.url,
        bank: LEGACY_BANK,
        apiKey,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(namespace === undefined ? {} : { namespace }),
        ...(writer === undefined ? {} : { writer }),
        ...(sourceKey === undefined ? {} : { sourceKey }),
        ...(recallCacheMs === undefined ? {} : { recallCacheMs }),
        ...(mentalModelsCacheMs === undefined ? {} : { mentalModelsCacheMs }),
        ...(autoRecall === undefined ? {} : { autoRecall }),
      },
    })
    resources.push(() => service.close())
    return service
  }
  return {
    url: http.url,
    requests: http.requests,
    close: http.close,
    open,
    banks,
    controls,
    retained,
    deleted,
    bank,
  }
}
