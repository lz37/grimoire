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
const REVISION_KEY = 'grimoire_legend_revision'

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
export type TestBank = { name: string; facts: Map<string, TestFact>; operations: Set<string> }

export interface OpenConfig {
  bankMode?: 'per-space' | 'shared'
  apiKey?: string
  namespace?: string
  writer?: string
  sourceKey?: string
  provisionBanks?: boolean
}

export interface HindsightFixture {
  url: string
  requests: Request[]
  close: () => Promise<void>
  open: (path: string, config?: OpenConfig) => MemoryService
  banks: Map<string, TestBank>
  aliases: Map<string, string>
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
    space: 'private-project-identity',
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
  defaults: { bankMode?: OpenConfig['bankMode']; observations?: boolean } = {},
): Promise<HindsightFixture> {
  const banks = new Map([[LEGACY_BANK, bank(LEGACY_BANK)]])
  const aliases = new Map<string, string>()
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
      if (req.url.pathname === BANKS && req.method === 'GET') {
        const q = req.url.searchParams.get('q') ?? ''
        const limit = Number(req.url.searchParams.get('limit'))
        const offset = Number(req.url.searchParams.get('offset'))
        const found = [...banks].flatMap(([bankId, data]) => {
          const matched = [...aliases].filter(
            ([alias, target]) => target === bankId && alias.includes(q),
          )
          return bankId.includes(q) || data.name.includes(q) || matched.length > 0
            ? [
                {
                  bank_id: bankId,
                  name: data.name,
                  matched_aliases: matched.map(([alias]) => alias),
                },
              ]
            : []
        })
        reply(res, {
          banks: found.slice(offset, offset + limit),
          total: found.length,
          offset,
          limit,
        })
        return
      }
      const [, named, route = ''] =
        /^\/v1\/default\/banks\/([^/]+)(.*)$/u.exec(req.url.pathname) ?? []
      const bankId = aliases.get(named) ?? named
      const entry = banks.get(bankId)
      if (req.method === 'PUT' && !route && bankId) {
        const name = field(req.body, 'name')
        assert(typeof name === 'string')
        const value = entry ?? bank(name)
        value.name = name
        banks.set(bankId, value)
        reply(res, { bank_id: bankId, name })
        return
      }
      if (!entry) {
        reply(res, {}, 404)
        return
      }
      if (req.method === 'GET' && route === '/config') {
        reply(res, { bank_id: bankId, config: { store_document_text: true }, overrides: {} })
        return
      }
      const tags = req.url.searchParams.getAll('tags')
      const bodyTags = field(req.body, 'tags')
      if (Array.isArray(bodyTags)) tags.push(...bodyTags)
      const match = req.url.searchParams.get('tags_match') ?? field(req.body, 'tags_match')
      const scoped = () =>
        [...entry.facts.values()].filter((row) => {
          if (match === 'exact') {
            return row.tags.length === tags.length && tags.every((tag) => row.tags.includes(tag))
          }
          if (tags.length === 0) return true
          return (
            (match !== 'any_strict' && row.tags.length === 0) ||
            row.tags.some((tag) => tags.includes(tag))
          )
        })
      if (req.method === 'POST' && route === '/memories') {
        const operationId = field(req.body, 'operation_id')
        const items = field(req.body, 'items')
        assert(typeof operationId === 'string' && Array.isArray(items) && items.length === 1)
        const input: unknown = items[0]
        const sourceId = field(input, 'document_id')
        const rawMetadata = field(input, 'metadata')
        assert(
          rawMetadata !== null && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata),
        )
        const metadata: Record<string, string> = {}
        for (const [key, value] of Object.entries(rawMetadata)) {
          assert(typeof value === 'string')
          metadata[key] = value
        }
        const revision = field(metadata, REVISION_KEY)
        const content = field(input, 'content')
        const inputTags = field(input, 'tags')
        assert(
          typeof sourceId === 'string' &&
            typeof revision === 'string' &&
            typeof content === 'string',
        )
        assert(
          Array.isArray(inputTags) && inputTags.length === 1 && typeof inputTags[0] === 'string',
        )
        const fact: TestFact = {
          id: randomUUID(),
          text: content,
          fact_type: 'world',
          document_id: sourceId,
          metadata,
          tags: [inputTags[0]],
          state: 'valid',
          updated_at: REVISION,
          mentioned_at: REVISION,
        }
        entry.facts.set(fact.id, fact)
        entry.operations.add(operationId)
        retained.push({ bankId, sourceId, operationId })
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
          if (row.state === 'valid') results.push({ ...row, type: row.fact_type })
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
            bank_id: bankId,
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
      bankMode = defaults.bankMode,
      apiKey,
      namespace,
      writer,
      sourceKey,
      provisionBanks,
    } = config
    const service = createMemoryService(path, {
      provider: 'hindsight',
      options: {
        url: http.url,
        bank: LEGACY_BANK,
        ...(bankMode === undefined ? {} : { bankMode }),
        apiKey,
        ...(namespace === undefined ? {} : { namespace }),
        ...(writer === undefined ? {} : { writer }),
        ...(sourceKey === undefined ? {} : { sourceKey }),
        ...(provisionBanks === undefined ? {} : { provisionBanks }),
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
    aliases,
    controls,
    retained,
    deleted,
    bank,
  }
}
