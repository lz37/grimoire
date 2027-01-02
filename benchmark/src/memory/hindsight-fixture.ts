import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'

import { object } from 'e2e/harness/arguments'

import { jsonObject } from './json-lines.ts'

interface FixtureDocument {
  id: string
  tags: readonly string[]
  metadata: Record<string, unknown>
  items: FixtureItem[]
}

interface FixtureItem {
  id: string
  documentId: string
  text: string
  state: 'valid' | 'invalidated'
  updatedAt: string
  invalidatedAt?: string
  mentionedAt: string
}

interface FixtureOperation {
  id: string
  type: 'batch_retain'
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'
}

export interface FixtureStats {
  calls: number
  routes: Record<string, number>
  unscoped: number
  versionChecks: number
}

export interface HindsightFixture {
  readonly url: string
  readonly bank: string
  readonly stats: () => FixtureStats
  readonly close: () => Promise<void>
  /** Switch the same loopback URL/domain into a 503 availability outage. */
  readonly fail?: () => void
}

function send(res: http.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function body(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
  }
  return chunks.length === 0 ? {} : jsonObject(Buffer.concat(chunks).toString('utf8'))
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : []
}

const HARNESS_TAG = 'harness:grimoire'
const PROTOCOL_TAG = 'protocol:legendlore:v1'

function semanticTag(tag: string): boolean {
  return (
    !tag.includes('*') &&
    tag.trim() === tag &&
    (tag === 'global' || /^(?:node|project):\S/u.test(tag))
  )
}

function retainTags(tagsValue: unknown, scopes: unknown): string[] | undefined {
  const tags = stringList(tagsValue)
  const semantic = tags.filter(semanticTag)
  if (
    semantic.length === 0 ||
    !tags.includes(HARNESS_TAG) ||
    !tags.includes(PROTOCOL_TAG) ||
    tags.length !== semantic.length + 2 ||
    new Set(tags).size !== tags.length ||
    !Array.isArray(scopes) ||
    scopes.length !== semantic.length
  )
    return undefined
  const scoped = new Set<string>()
  for (const scope of scopes) {
    const entries = stringList(scope)
    const [tag] = entries
    if (entries.length !== 1 || tag === undefined || !semantic.includes(tag)) return undefined
    scoped.add(tag)
  }
  return scoped.size === semantic.length ? tags : undefined
}

type TagScope = { tags: readonly string[]; match: 'all_strict' | 'any_strict' }

function tagScope(tagsValue: unknown, matchValue: unknown): TagScope | undefined {
  const tags = stringList(tagsValue)
  return tags.length > 0 &&
    tags.every(semanticTag) &&
    (matchValue === 'all_strict' || matchValue === 'any_strict')
    ? { tags, match: matchValue }
    : undefined
}

function matchesTags(tags: readonly string[], scope: TagScope): boolean {
  const hasTag = (tag: string) => tags.includes(tag)
  return scope.match === 'all_strict' ? scope.tags.every(hasTag) : scope.tags.some(hasTag)
}

function revisionOf(metadata: unknown): string | undefined {
  if (!object(metadata)) return undefined
  const revision = metadata.grimoire_legend_revision
  return typeof revision === 'string' && revision.length > 0 ? revision : undefined
}

/**
 * Loopback Hindsight 1.3.0 contract fixture for the memory benchmark.
 * It is explicitly offline contract/fault evidence, never an intelligent-result
 * arm: no model runs behind it and its responses are derived from the retained
 * text. Only localhost receives connections.
 */
export async function startHindsightFixture(bank = 'grimoire-bench'): Promise<HindsightFixture> {
  let tick = 0
  let failed = false
  let bankName: string | undefined
  const clock = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000).toISOString()
  const documents = new Map<string, FixtureDocument>()
  const operations = new Map<string, FixtureOperation>()
  const stats: FixtureStats = { calls: 0, routes: {}, unscoped: 0, versionChecks: 0 }

  function bump(route: string) {
    stats.calls += 1
    stats.routes[route] = (stats.routes[route] ?? 0) + 1
  }

  function itemRow(item: FixtureItem, document: FixtureDocument) {
    return {
      id: item.id,
      text: item.text,
      fact_type: 'world',
      state: item.state,
      tags: document.tags,
      document_id: item.documentId,
      metadata: document.metadata,
      updated_at: item.updatedAt,
      ...(item.invalidatedAt === undefined ? {} : { invalidated_at: item.invalidatedAt }),
      mentioned_at: item.mentionedAt,
      source_memory_ids: [] as string[],
    }
  }

  function documentRow(document: FixtureDocument) {
    return {
      id: document.id,
      bank_id: bank,
      tags: document.tags,
      document_metadata: document.metadata,
      memory_unit_count: document.items.filter((item) => item.state === 'valid').length,
    }
  }

  function bankItems(scope: TagScope) {
    return [...documents.values()]
      .filter((document) => matchesTags(document.tags, scope))
      .flatMap((document) => document.items.map((item) => ({ item, document })))
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (failed) {
      bump('503 outage')
      send(res, 503, { detail: 'synthetic availability outage' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/version') {
      bump('GET /version')
      stats.versionChecks += 1
      send(res, 200, { api_version: '1.3.0', features: { observations: false } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/health/ready') {
      bump('GET /health/ready')
      send(res, 200, { status: 'ready' })
      return
    }
    const prefix = `/v1/default/banks/${encodeURIComponent(bank)}`
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      send(res, 404, { detail: 'unknown bank route' })
      return
    }
    const route = url.pathname.slice(prefix.length) || '/'
    const routeLabel =
      route === '/memories/recall' || route === '/memories/list'
        ? route
        : route
            .replace(/\/memories\/[^/]+$/u, '/memories/:id')
            .replace(/\/documents\/[^/]+$/u, '/documents/:id')
            .replace(/\/operations\/[^/]+$/u, '/operations/:id')
    bump(`${req.method ?? 'GET'} ${routeLabel}`)

    if (req.method === 'PUT' && route === '/') {
      const payload = await body(req)
      if (payload === undefined) {
        send(res, 400, { detail: 'invalid bank request' })
        return
      }
      bankName = typeof payload.name === 'string' ? payload.name : (bankName ?? bank)
      send(res, 200, {
        bank_id: bank,
        name: bankName,
        disposition: { skepticism: 3, literalism: 3, empathy: 3 },
        mission: '',
      })
      return
    }
    if (bankName === undefined) {
      send(res, 404, { detail: 'bank not found' })
      return
    }
    if (req.method === 'GET' && route === '/config') {
      send(res, 200, { bank_id: bank, config: {}, overrides: {} })
      return
    }

    if (req.method === 'POST' && route === '/memories') {
      const payload = await body(req)
      const operationId = payload?.operation_id
      const items = payload?.items
      const candidate: unknown = Array.isArray(items) && items.length === 1 ? items[0] : undefined
      const first = object(candidate) ? candidate : undefined
      const tags = retainTags(first?.tags, first?.observation_scopes)
      const documentId = first?.document_id
      const revision = revisionOf(first?.metadata)
      const content = first?.content
      if (
        typeof operationId !== 'string' ||
        typeof documentId !== 'string' ||
        typeof revision !== 'string' ||
        typeof content !== 'string' ||
        tags === undefined ||
        payload?.async !== true ||
        !object(first?.metadata)
      ) {
        send(res, 400, { detail: 'invalid retain request' })
        return
      }
      const createdAt = clock()
      const metadata: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(first.metadata)) {
        if (typeof value === 'string') metadata[key] = value
      }
      if (revisionOf(metadata) === undefined) {
        send(res, 400, { detail: 'invalid retain metadata' })
        return
      }
      const item: FixtureItem = {
        id: randomUUID(),
        documentId,
        text: content,
        state: 'valid',
        updatedAt: createdAt,
        mentionedAt: createdAt,
      }
      documents.set(documentId, { id: documentId, tags, metadata, items: [item] })
      operations.set(operationId, { id: operationId, type: 'batch_retain', status: 'completed' })
      send(res, 200, {
        success: true,
        bank_id: bank,
        items_count: 1,
        async: true,
        operation_id: operationId,
      })
      return
    }

    const operationMatch = /^\/operations\/([^/]+)$/u.exec(route)
    if (req.method === 'GET' && operationMatch) {
      const id = decodeURIComponent(operationMatch[1] ?? '')
      const operation = operations.get(id)
      send(res, 200, {
        operation_id: id,
        operation_type: 'batch_retain',
        status: operation?.status ?? 'not_found',
      })
      return
    }

    if (req.method === 'POST' && route === '/memories/recall') {
      const payload = await body(req)
      const scope = tagScope(payload?.tags, payload?.tags_match)
      if (scope === undefined) {
        stats.unscoped += 1
        send(res, 400, { detail: 'explicit tag scope is required' })
        return
      }
      const query = typeof payload?.query === 'string' ? payload.query.trim().toLowerCase() : ''
      const tokens = query.split(/[^\p{L}\p{N}_.-]+/u).filter((token) => token.length >= 2)
      const ranked = bankItems(scope)
        .filter(({ item }) => item.state === 'valid')
        .map(({ item, document }) => {
          const text = item.text.toLowerCase()
          const score =
            query.length > 0 && text.includes(query)
              ? 100
              : tokens.filter((token) => text.includes(token)).length
          return { item, document, score }
        })
        .filter(({ score }) => score > 0)
      ranked.sort(
        (left, right) =>
          right.score - left.score || right.item.updatedAt.localeCompare(left.item.updatedAt),
      )
      send(res, 200, {
        results: ranked.map(({ item, document }) => ({
          id: item.id,
          text: item.text,
          type: 'world',
          tags: document.tags,
          document_id: item.documentId,
          metadata: document.metadata,
        })),
      })
      return
    }

    if (req.method === 'GET' && route === '/memories/list') {
      const scope = tagScope(url.searchParams.getAll('tags'), url.searchParams.get('tags_match'))
      if (scope === undefined) {
        stats.unscoped += 1
        send(res, 400, { detail: 'explicit tag scope is required' })
        return
      }
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const offset = Number(url.searchParams.get('offset') ?? '0')
      if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
        send(res, 400, { detail: 'invalid page' })
        return
      }
      const state = url.searchParams.get('state')
      const documentId = url.searchParams.get('document_id')
      if (documentId !== null && scope.match !== 'all_strict') {
        stats.unscoped += 1
        send(res, 400, { detail: 'strict intersection is required for document-fact proof' })
        return
      }
      const rows = bankItems(scope).filter(
        ({ item }) =>
          (state === null || item.state === state) &&
          (documentId === null || item.documentId === documentId),
      )
      rows.sort((left, right) => right.item.updatedAt.localeCompare(left.item.updatedAt))
      send(res, 200, {
        items: rows
          .slice(offset, offset + limit)
          .map(({ item, document }) => itemRow(item, document)),
        total: rows.length,
        limit,
        offset,
      })
      return
    }

    if (req.method === 'GET' && route === '/documents') {
      const scope = tagScope(url.searchParams.getAll('tags'), url.searchParams.get('tags_match'))
      if (scope === undefined || scope.match !== 'all_strict') {
        stats.unscoped += 1
        send(res, 400, { detail: 'strict intersection is required for document proof' })
        return
      }
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const offset = Number(url.searchParams.get('offset') ?? '0')
      const q = url.searchParams.get('q')
      if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
        send(res, 400, { detail: 'invalid page' })
        return
      }
      const rows = [...documents.values()].filter(
        (document) => matchesTags(document.tags, scope) && (q === null || document.id.includes(q)),
      )
      send(res, 200, {
        items: rows.slice(offset, offset + limit).map(documentRow),
        total: rows.length,
        limit,
        offset,
      })
      return
    }

    const documentMatch = /^\/documents\/([^/]+)$/u.exec(route)
    if (documentMatch) {
      const id = decodeURIComponent(documentMatch[1] ?? '')
      const document = documents.get(id)
      if (req.method === 'GET') {
        if (document === undefined) send(res, 404, { detail: 'document not found' })
        else send(res, 200, documentRow(document))
        return
      }
      if (req.method === 'DELETE') {
        if (document === undefined) {
          send(res, 404, { detail: 'document not found' })
          return
        }
        const count = document.items.length
        documents.delete(id)
        send(res, 200, { success: true, document_id: id, memory_units_deleted: count })
        return
      }
    }

    const memoryMatch = /^\/memories\/([^/]+)$/u.exec(route)
    if (req.method === 'PATCH' && memoryMatch) {
      const id = decodeURIComponent(memoryMatch[1] ?? '')
      const payload = await body(req)
      const entry = [...documents.values()]
        .flatMap((document) => document.items.map((item) => ({ item, document })))
        .find(({ item }) => item.id === id)
      if (entry === undefined) {
        send(res, 404, { detail: 'memory not found' })
        return
      }
      if (typeof payload?.text === 'string') {
        entry.item.text = payload.text
        entry.item.updatedAt = clock()
      } else if (payload?.state === 'invalidated') {
        entry.item.state = 'invalidated'
        entry.item.invalidatedAt = clock()
      } else {
        send(res, 400, { detail: 'unsupported memory change' })
        return
      }
      send(res, 200, {
        id: entry.item.id,
        text: entry.item.text,
        type: 'world',
        document_id: entry.item.documentId,
        tags: entry.document.tags,
        metadata: entry.document.metadata,
        state: entry.item.state,
        ...(entry.item.invalidatedAt === undefined
          ? { edited_at: entry.item.updatedAt }
          : { invalidated_at: entry.item.invalidatedAt }),
      })
      return
    }

    send(res, 404, { detail: 'unknown route' })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('fixture address unavailable')
  return {
    url: `http://127.0.0.1:${address.port}`,
    bank,
    stats: () => ({ ...stats, routes: { ...stats.routes } }) satisfies FixtureStats,
    fail: () => {
      failed = true
    },
    close: async () => {
      const closed = once(server, 'close')
      server.closeAllConnections()
      server.close()
      await closed
    },
  }
}

/**
 * Owned loopback endpoint that consistently returns HTTP 503. The Hindsight
 * transport classifies 503 as an availability fault, so the fault arm proves
 * an explicit failure without a local fallback result.
 */
export async function startHindsightFaultFixture(
  bank = 'grimoire-bench',
): Promise<HindsightFixture> {
  const stats: FixtureStats = { calls: 0, routes: {}, unscoped: 0, versionChecks: 0 }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = `${req.method ?? 'GET'} ${url.pathname}`
    stats.calls += 1
    stats.routes[route] = (stats.routes[route] ?? 0) + 1
    send(res, 503, { detail: 'synthetic availability outage' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('fault fixture address unavailable')
  return {
    url: `http://127.0.0.1:${address.port}`,
    bank,
    stats: () => ({ ...stats, routes: { ...stats.routes } }) satisfies FixtureStats,
    close: async () => {
      const closed = once(server, 'close')
      server.closeAllConnections()
      server.close()
      await closed
    },
  }
}

/**
 * Reserve an owned loopback port and close it again. Connecting to the returned
 * URL is refused before any bytes are sent, which makes a durable retain stay
 * queued with a pending_sync receipt instead of being accepted or deferred as
 * an unknown write outcome.
 */
export async function closedLoopbackEndpoint(bank = 'grimoire-bench') {
  const server = http.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('pending fixture address unavailable')
  const closed = once(server, 'close')
  server.close()
  await closed
  return { url: `http://127.0.0.1:${address.port}`, bank }
}
