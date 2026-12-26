import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createMemoryService, MemoryError } from '#legendlore/index'
import { HindsightClient } from '#legendlore/providers/hindsight/client'

import type { ServerResponse } from 'node:http'

import type { RemoteReference, RemoteScope, SourceVersion } from '#legendlore/common/remote'
import type { MemoryService } from '#legendlore/index'

// Wire fixtures use Hindsight's public v1.3.0 REST schema, not a fake provider client.
const API = '/v1/default/banks/test-bank'
const TAG = 'legend-test-project'
const OTHER = 'legend-test-node'
const AUTH = 'fixture-token'
const BEFORE = '2026-06-04T10:01:02.123450+00:00'
const AFTER = '2026-06-04T10:01:02.123451+00:00'
const LATEST = '2026-06-04T10:01:02.123452+00:00'
const SOURCE: SourceVersion = { id: 'source-one', revision: 'input-1' }
const SECOND: SourceVersion = { id: 'source-two', revision: 'input-2' }

function uuid(n: number): string {
  return `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function scope(tag = TAG, signal = new AbortController().signal): RemoteScope {
  return { key: tag, signal, check: () => undefined, verify: async () => undefined }
}

type Request = { method: string; url: URL; body: unknown; authorization: string | undefined }
type Handler = (request: Request, response: ServerResponse) => void
const stops: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()))
})

const FEATURES = {
  observations: true,
  mcp: false,
  worker: true,
  bank_config_api: false,
  bank_llm_health: false,
  file_upload_api: false,
  document_export_api: false,
  document_import_api: false,
  knowledge_banks: false,
  audit_log: false,
  llm_trace: false,
  store_document_text: true,
}

async function listen(
  handle: Handler,
  version: () => unknown = () => '1.3.0',
  features: () => unknown = () => FEATURES,
) {
  const requests: Request[] = []
  const server = createServer((req, res) => {
    req.setEncoding('utf8')
    let data = ''
    req.on('data', (chunk: string) => {
      data += chunk
    })
    req.on('end', () => {
      if (req.url === undefined || req.method === undefined) {
        res.writeHead(400).end()
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const body: unknown = data === '' ? undefined : JSON.parse(data)
      const request = { url, method: req.method, body, authorization: req.headers.authorization }
      requests.push(request)
      if (url.pathname === '/version' && request.method === 'GET') {
        reply(res, { api_version: version(), features: features() })
      } else handle(request, res)
    })
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('fixture listener is unavailable')
  let closing: Promise<void> | undefined
  const close = () => {
    if (closing !== undefined) return closing
    const closed = Promise.withResolvers<void>()
    closing = closed.promise
    server.close(() => closed.resolve())
    server.closeAllConnections()
    return closing
  }
  stops.push(close)
  const url = `http://127.0.0.1:${address.port}`
  const client = (timeoutMs?: number) =>
    new HindsightClient({ url, bank: 'test-bank', apiKey: AUTH, timeoutMs, singleTagGuard: true })
  return { url, client, requests, close }
}

function reply(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

function list(request: Request, response: ServerResponse, entries: unknown[]): void {
  const offset = Number(request.url.searchParams.get('offset'))
  const limit = Number(request.url.searchParams.get('limit'))
  reply(response, {
    items: entries.slice(offset, offset + limit),
    total: entries.length,
    offset,
    limit,
  })
}

function unavailableRoute(_request: Request, response: ServerResponse): void {
  reply(response, { detail: 'Unexpected fixture route' }, 404)
}

function fact(n: number, source: SourceVersion, text: string, updatedAt = BEFORE) {
  return {
    id: uuid(n),
    text,
    fact_type: 'world',
    document_id: source.id,
    metadata: { grimoire_legend_revision: source.revision },
    tags: [TAG],
    state: 'valid',
    updated_at: updatedAt,
    mentioned_at: BEFORE,
    source_memory_ids: [],
  }
}

function observation(n: number, text: string, sourceIds: string[], updatedAt = LATEST) {
  return {
    id: uuid(n),
    text,
    fact_type: 'observation',
    tags: [TAG],
    state: 'valid',
    updated_at: updatedAt,
    mentioned_at: BEFORE,
    source_memory_ids: sourceIds,
  }
}

function document(source: SourceVersion, facts: number, matchedFields?: readonly string[]) {
  return {
    id: source.id,
    bank_id: 'test-bank',
    tags: [TAG],
    document_metadata: { grimoire_legend_revision: source.revision },
    memory_unit_count: facts,
    matched_fields: matchedFields,
  }
}

function params(request: Request): Record<string, string> {
  return Object.fromEntries(request.url.searchParams)
}

describe('configured memory service', () => {
  it('does not silently create a text store for an unknown, legacy or malformed provider', () => {
    const directory = mkdtempSync(join(tmpdir(), 'legend-invalid-'))
    const options = { url: 'http://127.0.0.1:9', bank: 'test-bank' }
    try {
      for (const config of [
        { fallback: true, hindsight: options },
        { provider: 'unsupported', fallback: true },
        { options },
        { provider: 'hindsight' },
        { provider: 'hindsight', options: { ...options, bank: '../invalid' } },
        { provider: 'hindsight', options: { ...options, singleTagGuard: 'false' } },
        { provider: 'hindsight', options: { ...options, fallback: false } },
      ]) {
        expect(() => createMemoryService(directory, config)).toThrow(MemoryError)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('reopens originals after credential rotation but never falls back on denial or across banks', async () => {
    let code = 503
    const fixture = await listen((req, res) => {
      if (
        req.method === 'POST' &&
        req.url.pathname === `${API}/memories` &&
        req.body &&
        typeof req.body === 'object' &&
        'operation_id' in req.body
      ) {
        reply(res, {
          success: true,
          bank_id: 'test-bank',
          items_count: 1,
          async: true,
          operation_id: req.body.operation_id,
        })
      } else {
        reply(res, { detail: 'fixture fault' }, code)
      }
    })
    const directory = mkdtempSync(join(tmpdir(), 'legend-options-'))
    const config = {
      provider: 'hindsight',
      options: { url: fixture.url, bank: 'test-bank', singleTagGuard: true },
    }
    const ctx = {
      space: 'project',
      binding: 'directory',
      canWrite: true,
      signal: new AbortController().signal,
      check: () => undefined,
      verify: async () => undefined,
    }
    const reader = { ...ctx, canWrite: false }
    const recall = { action: 'recall', query: 'orchard' } as const
    let service = createMemoryService(directory, config)
    try {
      const saved = await service.execute(ctx, { action: 'retain', text: 'private orchard' })
      expect(saved).toMatchObject({ source: 'hindsight', status: 'accepted' })
      service.close()
      service = createMemoryService(directory, {
        ...config,
        options: { ...config.options, apiKey: AUTH },
      })
      expect(await service.execute(reader, recall)).toMatchObject({
        source: 'fallback',
        items: [{ text: 'private orchard', sourceId: saved.id }],
      })
      expect(fixture.requests.at(-1)?.authorization).toBe(`Bearer ${AUTH}`)
      code = 401
      await expect(service.execute(reader, recall)).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'rejected' },
      })
      code = 503
      service.close()
      service = createMemoryService(directory, {
        ...config,
        options: { ...config.options, bank: 'other-bank' },
      })
      expect(await service.execute(reader, recall)).toEqual({ source: 'fallback', items: [] })
      service.close()
      service = createMemoryService(directory, { ...config, fallback: false })
      await expect(service.execute(reader, recall)).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'unavailable' },
      })
    } finally {
      service.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('Hindsight 1.3.0 HTTP adapter', () => {
  it('pins the release before every call and does not access bank data after a version change', async () => {
    let version = '1.3.0'
    const fixture = await listen(
      (req, res) => list(req, res, []),
      () => version,
    )
    const client = fixture.client()
    expect(await client.recall(scope(), undefined, 5)).toEqual([])
    for (const other of ['1.3.1', '1.3.0-rc.1', '1.30.0']) {
      version = other
      // oxlint-disable-next-line no-await-in-loop -- Each call must see the current version reply.
      await expect(client.retain(scope(), SOURCE, 'never sent', uuid(100))).rejects.toMatchObject({
        kind: 'contract',
      })
    }
    expect(fixture.requests.map(({ url }) => url.pathname)).toEqual([
      '/version',
      `${API}/memories/list`,
      '/version',
      '/version',
      '/version',
    ])
    expect(fixture.requests.every(({ authorization }) => authorization === `Bearer ${AUTH}`)).toBe(
      true,
    )
  })

  it('rejects unguarded observations or an unknown feature setting before any bank request', async () => {
    let features: unknown = FEATURES
    const fixture = await listen(unavailableRoute, undefined, () => features)
    const unguarded = new HindsightClient({ url: fixture.url, bank: 'test-bank' })
    const message: unknown = expect.stringContaining('single-tag guard')
    await expect(unguarded.retain(scope(), SOURCE, 'do not ingest', uuid(8))).rejects.toMatchObject(
      {
        kind: 'rejected',
        message,
      },
    )
    const guarded = fixture.client()
    for (const invalid of [undefined, {}, { ...FEATURES, observations: 'false' }]) {
      features = invalid
      // oxlint-disable-next-line no-await-in-loop -- Keep the fixture features fixed for this call.
      await expect(guarded.recall(scope(), 'do not send', 3)).rejects.toMatchObject({
        kind: 'contract',
      })
    }
    expect(fixture.requests.map(({ url }) => url.pathname)).toEqual(Array(4).fill('/version'))
  })

  it('uses facts only when observations are disabled even if the provider returns a stray observation', async () => {
    const sourceFact = fact(15, SOURCE, 'live fact')
    const stray = observation(16, 'must not be returned', [sourceFact.id])
    const fixture = await listen(
      (req, res) => {
        if (req.method === 'POST' && req.url.pathname === `${API}/memories/recall`) {
          reply(res, {
            results: [
              { id: stray.id, text: stray.text, type: 'observation', tags: [TAG] },
              {
                id: sourceFact.id,
                text: sourceFact.text,
                type: 'world',
                tags: [TAG],
                document_id: SOURCE.id,
                metadata: sourceFact.metadata,
              },
            ],
          })
        } else if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
          list(req, res, [stray, sourceFact])
        } else unavailableRoute(req, res)
      },
      undefined,
      () => ({ ...FEATURES, observations: false }),
    )
    const client = new HindsightClient({ url: fixture.url, bank: 'test-bank' })
    const recent = await client.recall(scope(), undefined, 2)
    expect(recent.map(({ id }) => id)).toEqual([sourceFact.id])
    const ranked = await client.recall(scope(), 'facts only', 2)
    expect(ranked.map(({ id }) => id)).toEqual([sourceFact.id])
    expect(fixture.requests.find(({ method }) => method === 'POST')?.body).toMatchObject({
      types: ['world', 'experience'],
      tags: [TAG],
      tags_match: 'exact',
    })
  })

  it.each(['', '   ', '*'])('does not turn scope %j into a remote query', async (tag) => {
    const fixture = await listen(unavailableRoute)
    const client = fixture.client()
    await expect(client.recall(scope(tag), 'forbidden query', 5)).rejects.toMatchObject({
      kind: 'rejected',
    })
    expect(fixture.requests).toEqual([])
  })

  it('keeps exact scope, revisions, and full live provenance in ranked and recent results', async () => {
    const owned = fact(1, SOURCE, 'one fact')
    const second = fact(2, SECOND, 'another fact', AFTER)
    const foreign = { ...fact(3, SECOND, 'foreign signal'), tags: [OTHER] }
    const mixed = { ...fact(4, SECOND, 'mixed signal'), tags: [TAG, OTHER] }
    const untagged = { ...fact(5, SECOND, 'untagged signal'), tags: [] }
    const invalid = { ...fact(6, SECOND, 'invalid signal'), state: 'invalidated' }
    const unknown = { ...fact(7, SECOND, 'unknown source'), metadata: {} }
    const cross = observation(8, 'cross-space observation', [owned.id, foreign.id])
    const stale = observation(
      9,
      'derived before an edit in the same millisecond',
      [owned.id, second.id],
      BEFORE,
    )
    const missing = observation(10, 'missing source observation', [owned.id, invalid.id])
    const proven = observation(11, 'two sources', [owned.id, second.id])
    const nested = observation(12, 'indirect observation', [proven.id])
    const rankedStale = fact(13, SOURCE, 'edited while ranking')
    const rows = [
      foreign,
      mixed,
      untagged,
      invalid,
      unknown,
      cross,
      stale,
      missing,
      proven,
      nested,
      owned,
      second,
      rankedStale,
    ]
    const rank = [
      proven,
      cross,
      foreign,
      mixed,
      untagged,
      missing,
      stale,
      invalid,
      unknown,
      nested,
      second,
      owned,
      { ...rankedStale, text: 'previous text' },
    ]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall` && req.method === 'POST') {
        reply(res, {
          results: rank.map((row) => ({
            id: row.id,
            type: row.fact_type,
            text: row.text,
            tags: row.tags,
            document_id: 'document_id' in row ? row.document_id : undefined,
            metadata: 'metadata' in row ? row.metadata : undefined,
          })),
          source_facts: { [foreign.id]: foreign },
          chunks: { foreign: { text: 'must not be projected' } },
        })
      } else if (req.url.pathname === `${API}/memories/list` && req.method === 'GET') {
        // Even if an intermediary disregards filters, no unsafe row becomes visible.
        list(req, res, rows)
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.recall(scope(), 'search fixture', 8)).toEqual([
      {
        id: proven.id,
        kind: 'observation',
        revision: LATEST,
        time: BEFORE,
        text: proven.text,
        sources: [SOURCE, SECOND],
        proof: [
          { id: owned.id, revision: BEFORE },
          { id: second.id, revision: AFTER },
        ],
      },
      {
        id: second.id,
        kind: 'fact',
        revision: AFTER,
        time: BEFORE,
        text: second.text,
        sources: [SECOND],
      },
      {
        id: owned.id,
        kind: 'fact',
        revision: BEFORE,
        time: BEFORE,
        text: owned.text,
        sources: [SOURCE],
      },
    ])
    expect((await client.recall(scope(), undefined, 5)).map(({ id }) => id)).toEqual([
      proven.id,
      owned.id,
      second.id,
      rankedStale.id,
    ])
    const search = fixture.requests.find(({ method }) => method === 'POST')
    expect(search?.body).toEqual({
      query: 'search fixture',
      tags: [TAG],
      tags_match: 'exact',
      prefer_observations: false,
      include: { entities: null, chunks: null, source_facts: null },
    })
    const lists = fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/list`)
    for (const req of lists) {
      expect(params(req)).toMatchObject({
        tags: TAG,
        tags_match: 'exact',
        state: 'valid',
        time_field: 'created_at',
      })
    }
    expect(lists.map(({ url }) => url.searchParams.get('offset'))).toEqual(['0', '0', '5', '10'])
    expect(
      fixture.requests
        .filter(({ url }) => url.pathname.startsWith(`${API}/memories/`))
        .every(
          ({ url }) =>
            url.pathname === `${API}/memories/list` || url.pathname === `${API}/memories/recall`,
        ),
    ).toBe(true)
  })

  it('backfills ranked and recent results past a locally suppressed fact', async () => {
    const suppressed = fact(71, SOURCE, 'quarantined fact')
    const eligible = fact(72, SECOND, 'eligible fact')
    const entries = [suppressed, eligible]
    const fixture = await listen((req, res) => {
      if (req.method === 'POST' && req.url.pathname === `${API}/memories/recall`) {
        reply(res, {
          results: entries.map((row) => ({
            id: row.id,
            text: row.text,
            type: row.fact_type,
            tags: row.tags,
            document_id: row.document_id,
            metadata: row.metadata,
          })),
        })
      } else if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
        list(req, res, entries)
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    const accept = ({ id }: RemoteReference) => id !== suppressed.id
    expect(await client.recall(scope(), undefined, 1, accept)).toMatchObject([{ id: eligible.id }])
    expect(await client.recall(scope(), 'one eligible result', 1, accept)).toMatchObject([
      { id: eligible.id },
    ])
    const listed = fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/list`)
    expect(
      listed.map(({ url }) => [url.searchParams.get('offset'), url.searchParams.get('limit')]),
    ).toEqual([
      ['0', '1'],
      ['1', '1'],
      ['0', '100'],
    ])
  })

  it('pages supporting facts independently of the requested recent limit', async () => {
    const supporting = fact(202, SOURCE, 'supporting fact')
    const recent = observation(201, 'recent observation', [supporting.id])
    const rows: unknown[] = [recent]
    for (let index = 1; index < 400; index += 1) {
      rows.push(
        index === 250
          ? supporting
          : { ...fact(300 + index, SECOND, `other ${index}`), tags: [OTHER] },
      )
    }
    const fixture = await listen((req, res) => {
      if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
        list(req, res, rows)
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.recall(scope(), undefined, 1)).toEqual([
      {
        id: recent.id,
        kind: 'observation',
        revision: LATEST,
        time: BEFORE,
        text: recent.text,
        sources: [SOURCE],
        proof: [{ id: supporting.id, revision: BEFORE }],
      },
    ])
    const listed = fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/list`)
    expect(
      listed.map(({ url }) => [url.searchParams.get('offset'), url.searchParams.get('limit')]),
    ).toEqual([
      ['0', '1'],
      ['1', '100'],
      ['101', '100'],
      ['201', '100'],
    ])
    for (const { url } of listed) {
      expect(url.searchParams.get('tags')).toBe(TAG)
      expect(url.searchParams.get('tags_match')).toBe('exact')
    }
  })

  it('returns an accepted receipt separately from processing, no facts, success, failure, or unknown', async () => {
    const OP = uuid(100)
    let state = 'pending'
    let docs: unknown[] = [document(SOURCE, 0)]
    const stored = fact(14, SOURCE, 'searchable fact')
    let facts = [{ ...stored, tags: [TAG, OTHER] }]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories` && req.method === 'POST') {
        reply(res, {
          success: true,
          bank_id: 'test-bank',
          items_count: 1,
          async: true,
          operation_id: OP,
        })
      } else if (req.url.pathname === `${API}/operations/${OP}` && req.method === 'GET') {
        reply(res, { operation_id: OP, operation_type: 'batch_retain', status: state })
      } else if (req.url.pathname === `${API}/documents` && req.method === 'GET') {
        list(req, res, docs)
      } else if (req.url.pathname === `${API}/memories/list` && req.method === 'GET') {
        list(req, res, facts)
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.retain(scope(), SOURCE, 'synthetic input', OP)).toEqual({ operationId: OP })
    expect(fixture.requests.find(({ method }) => method === 'POST')?.body).toEqual({
      async: true,
      operation_id: OP,
      items: [
        {
          content: 'synthetic input',
          document_id: SOURCE.id,
          metadata: { grimoire_legend_revision: SOURCE.revision },
          tags: [TAG],
          observation_scopes: [[TAG]],
        },
      ],
    })
    expect(await client.status(scope(), SOURCE, OP)).toBe('processing')
    expect(fixture.requests.some(({ url }) => url.pathname === `${API}/documents`)).toBe(false)
    state = 'completed'
    expect(await client.status(scope(), SOURCE, OP)).toBe('no_facts')
    docs = [document(SOURCE, 1)]
    expect(await client.status(scope(), SOURCE, OP)).toBe('unknown')
    facts = [stored]
    expect(await client.status(scope(), SOURCE, OP)).toBe('ready')
    docs = [
      { ...document(SOURCE, 2), tags: [OTHER] },
      document({ ...SOURCE, revision: 'some-other-revision' }, 2),
    ]
    expect(await client.status(scope(), SOURCE, OP)).toBe('unknown')
    for (const status of ['failed', 'cancelled', 'not_found']) {
      state = status
      // oxlint-disable-next-line no-await-in-loop -- Read this operation state before changing it.
      expect(await client.status(scope(), SOURCE, OP)).toBe(
        status === 'failed' ? 'failed' : 'unknown',
      )
    }
    expect(fixture.requests.filter(({ method }) => method === 'POST')).toHaveLength(1)
    for (const req of fixture.requests.filter(({ url }) => url.pathname === `${API}/documents`)) {
      expect(params(req)).toMatchObject({ tags: TAG, tags_match: 'exact', q: SOURCE.id })
    }
    expect(fixture.requests.some(({ url }) => url.searchParams.has('include_payload'))).toBe(false)
  })

  it('proves a document from the exact-tag list when a capped search omits it', async () => {
    const OP = uuid(110)
    const mentions = [1, 2].map((n) =>
      document({ id: `mention-${n}`, revision: 'other' }, 0, ['original_text']),
    )
    const decoys = [
      { ...document(SOURCE, 0), bank_id: 'other-bank' },
      { ...document(SOURCE, 0), tags: [OTHER] },
      { ...document({ ...SOURCE, revision: 'stale' }, 0) },
    ]
    const stored = fact(120, SOURCE, 'stored fact')
    const fixture = await listen((req, res) => {
      if (req.method === 'GET' && req.url.pathname === `${API}/operations/${OP}`) {
        reply(res, { operation_id: OP, operation_type: 'retain', status: 'completed' })
      } else if (req.method === 'GET' && req.url.pathname === `${API}/documents`) {
        const query = params(req)
        if (query.q === SOURCE.id) {
          const offset = Number(query.offset)
          const limit = Number(query.limit)
          reply(res, {
            items: mentions.slice(offset, offset + limit),
            total: mentions.length,
            offset,
            limit,
            total_is_estimate: true,
          })
        } else if (query.q === undefined) {
          list(req, res, [...decoys, document(SOURCE, 1)])
        } else unavailableRoute(req, res)
      } else if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
        list(req, res, [stored])
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.status(scope(), SOURCE, OP)).toBe('ready')
    const documents = fixture.requests.filter(({ url }) => url.pathname === `${API}/documents`)
    expect(
      documents.map(({ url }) => [
        url.searchParams.get('q'),
        url.searchParams.get('offset'),
        url.searchParams.get('limit'),
      ]),
    ).toEqual([
      [SOURCE.id, '0', '100'],
      [null, '0', '100'],
    ])
    for (const request of documents) {
      expect(params(request)).toMatchObject({ tags: TAG, tags_match: 'exact' })
    }
  })

  it('edits or retires only a proven current fact and leaves sibling facts intact', async () => {
    let first = fact(21, SOURCE, 'old text')
    const sibling = fact(22, SOURCE, 'sibling fact')
    const obsolete = observation(23, 'old derived text', [first.id], BEFORE)
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/documents` && req.method === 'GET') {
        list(req, res, [document(SOURCE, 2)])
      } else if (req.url.pathname === `${API}/memories/list` && req.method === 'GET') {
        list(req, res, [obsolete, first, sibling])
      } else if (req.url.pathname === `${API}/memories/${first.id}` && req.method === 'PATCH') {
        const { body } = req
        if (body === null || typeof body !== 'object') {
          reply(res, { detail: 'Expected a JSON patch object' }, 400)
          return
        }
        const text = 'text' in body ? body.text : undefined
        const state = 'state' in body ? body.state : undefined
        if (
          (text !== undefined && text !== null && typeof text !== 'string') ||
          (state !== undefined && state !== null && typeof state !== 'string')
        ) {
          reply(res, { detail: 'Expected string patch fields' }, 400)
          return
        }
        first = {
          ...first,
          text: text ?? first.text,
          state: state ?? first.state,
          updated_at: AFTER,
        }
        reply(res, {
          id: first.id,
          type: first.fact_type,
          text: first.text,
          document_id: first.document_id,
          metadata: first.metadata,
          tags: first.tags,
          state: first.state,
          edited_at: AFTER,
        })
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    const [derived, old] = await client.recall(scope(), undefined, 5)
    await expect(client.edit(scope(), derived, 'cannot edit an observation')).rejects.toMatchObject(
      { kind: 'rejected' },
    )
    await client.edit(scope(), old, 'corrected text')
    await expect(client.edit(scope(), old, 'would overwrite the edit')).rejects.toMatchObject({
      kind: 'conflict',
    })
    const current = await client.recall(scope(), undefined, 5)
    expect(current.map(({ text, revision }) => [text, revision])).toEqual([
      ['corrected text', AFTER],
      [sibling.text, BEFORE],
    ])
    await client.forget(scope(), current[0])
    expect((await client.recall(scope(), undefined, 5)).map(({ text }) => text)).toEqual([
      sibling.text,
    ])
    expect(
      fixture.requests
        .filter(({ method }) => method === 'PATCH')
        .map(({ url, body }) => [url.pathname, body]),
    ).toEqual([
      [`${API}/memories/${first.id}`, { text: 'corrected text' }],
      [`${API}/memories/${first.id}`, { state: 'invalidated' }],
    ])
    const proofs = fixture.requests.filter(({ url }) => url.searchParams.has('document_id'))
    expect(proofs).toHaveLength(3)
    for (const request of proofs) {
      expect(params(request)).toMatchObject({ document_id: SOURCE.id, tags: TAG, state: 'valid' })
    }
  })

  it('confirms a lost forget receipt only from the matching scoped archived revision', async () => {
    const row = fact(35, SOURCE, 'retired fact')
    const item: RemoteReference = {
      id: row.id,
      kind: 'fact',
      revision: BEFORE,
      sources: [SOURCE],
    }
    const archived = { ...row, state: 'invalidated', invalidated_at: AFTER }
    let archive: unknown[] = []
    const fixture = await listen((req, res) => {
      if (req.method === 'GET' && req.url.pathname === `${API}/documents`) {
        list(req, res, [document(SOURCE, archive.length === 0 ? 1 : 0)])
      } else if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
        list(req, res, req.url.searchParams.get('state') === 'invalidated' ? archive : [row])
      } else if (req.method === 'PATCH' && req.url.pathname === `${API}/memories/${row.id}`) {
        archive = [archived]
        res.destroy()
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.isForgotten(scope(), item)).toBe(false)
    await expect(client.forget(scope(), item)).rejects.toMatchObject({ kind: 'unknown' })
    expect(await client.isForgotten(scope(), item)).toBe(true)
    for (const other of [
      { ...archived, tags: [TAG, OTHER] },
      { ...archived, updated_at: AFTER },
      { ...archived, metadata: { grimoire_legend_revision: SECOND.revision } },
      { ...archived, state: 'valid' },
    ]) {
      archive = [other]
      // oxlint-disable-next-line no-await-in-loop -- Read this archive before replacing it.
      expect(await client.isForgotten(scope(), item)).toBe(false)
    }
    expect(fixture.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1)
    const proofs = fixture.requests.filter(
      ({ url }) => url.searchParams.get('state') === 'invalidated',
    )
    expect(proofs).toHaveLength(6)
    for (const proof of proofs) {
      expect(proof.method).toBe('GET')
      expect(proof.url.pathname).toBe(`${API}/memories/list`)
      expect(params(proof)).toMatchObject({
        tags: TAG,
        tags_match: 'exact',
        document_id: SOURCE.id,
      })
    }
    expect(
      fixture.requests.some(
        ({ method, url }) => method === 'GET' && url.pathname === `${API}/memories/${row.id}`,
      ),
    ).toBe(false)
  })

  it('rejects cross-domain ID operations, reverifies before a write, and never expands record deletion', async () => {
    const original = fact(31, SOURCE, 'body which may only be read through a scoped list')
    const item: RemoteReference = {
      id: original.id,
      kind: 'fact',
      revision: BEFORE,
      sources: [SOURCE],
    }
    let docTags = [OTHER]
    let factTags = [OTHER]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/documents` && req.method === 'GET') {
        list(req, res, [{ ...document(SOURCE, 1), tags: docTags }])
      } else if (req.url.pathname === `${API}/memories/list` && req.method === 'GET') {
        list(req, res, [{ ...original, tags: factTags }])
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    await expect(client.deleteSource(scope(), SOURCE)).rejects.toMatchObject({ kind: 'not_found' })
    docTags = [TAG]
    await expect(client.forget(scope(), item)).rejects.toMatchObject({ kind: 'not_found' })
    factTags = [TAG]
    const bindingLost = new Error('project binding changed')
    const revoked = {
      ...scope(),
      verify: async () => {
        throw bindingLost
      },
    }
    await expect(client.edit(revoked, item, 'do not send')).rejects.toBe(bindingLost)
    const before = fixture.requests.length
    const message: unknown = expect.stringContaining('remote fact remains')
    await expect(client.deleteRecord(scope(), item)).rejects.toMatchObject({
      kind: 'rejected',
      message,
    })
    expect(fixture.requests).toHaveLength(before)
    expect(
      fixture.requests.every(
        ({ method, url }) =>
          method === 'GET' &&
          ['/version', `${API}/documents`, `${API}/memories/list`].includes(url.pathname),
      ),
    ).toBe(true)
  })

  it('uses ID and revision proof for explicit document deletion and checks the acknowledgement', async () => {
    let receiptId = SECOND.id
    const fixture = await listen((req, res) => {
      if (req.method === 'GET' && req.url.pathname === `${API}/documents`) {
        list(req, res, [document(SECOND, 2), document(SOURCE, 1)])
      } else if (req.method === 'DELETE' && req.url.pathname === `${API}/documents/${SOURCE.id}`) {
        reply(res, {
          success: true,
          message: 'Deleted',
          document_id: receiptId,
          memory_units_deleted: 1,
        })
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    await expect(
      client.deleteSource(scope(), { ...SOURCE, revision: 'stale' }),
    ).rejects.toMatchObject({ kind: 'not_found' })
    await expect(client.deleteSource(scope(), SOURCE)).rejects.toMatchObject({ kind: 'unknown' })
    receiptId = SOURCE.id
    await client.deleteSource(scope(), SOURCE)
    expect(
      fixture.requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url.pathname),
    ).toEqual([`${API}/documents/${SOURCE.id}`, `${API}/documents/${SOURCE.id}`])
  })

  it('round-trips reserved characters through scoped document proof and deletion URLs', async () => {
    const tag = 'legend test %#?'
    const source: SourceVersion = { id: 'source id %#? & one', revision: 'input-1' }
    const scoped = { ...document(source, 1), tags: [tag] }
    const fixture = await listen((req, res) => {
      if (req.method === 'GET' && req.url.pathname === `${API}/documents`) {
        if (
          req.url.searchParams.get('q') !== source.id ||
          req.url.searchParams.get('tags') !== tag
        ) {
          unavailableRoute(req, res)
          return
        }
        list(req, res, [scoped])
        return
      }
      if (req.method === 'DELETE' && req.url.pathname.startsWith(`${API}/documents/`)) {
        let id: string | undefined
        try {
          id = decodeURIComponent(req.url.pathname.slice(`${API}/documents/`.length))
        } catch {
          id = undefined
        }
        if (id === source.id) {
          reply(res, {
            success: true,
            message: 'Deleted',
            document_id: source.id,
            memory_units_deleted: 1,
          })
          return
        }
      }
      unavailableRoute(req, res)
    })
    await fixture.client().deleteSource(scope(tag), source)
    const calls = fixture.requests.filter(({ url }) => url.pathname !== '/version')
    expect(calls.map(({ method }) => method)).toEqual(['GET', 'DELETE'])
    expect(calls[0]?.url.searchParams.get('q')).toBe(source.id)
    expect(calls[0]?.url.searchParams.get('tags')).toBe(tag)
    const deletion = calls[1]?.url.pathname.slice(`${API}/documents/`.length) ?? ''
    expect(decodeURIComponent(deletion)).toBe(source.id)
  })
})

describe('Hindsight provider faults', () => {
  it.each([401, 403, 404, 422, 429, 500])(
    'does not retry or disguise HTTP %i as availability or leak the response',
    async (code) => {
      const fixture = await listen((_req, res) =>
        reply(res, { detail: `${AUTH} unsafe echo` }, code),
      )
      const client = fixture.client()
      await expect(client.recall(scope(), 'synthetic query', 3)).rejects.toMatchObject({
        kind: 'rejected',
        message: `Hindsight request failed (HTTP ${code})`,
      })
      expect(fixture.requests.filter(({ url }) => url.pathname !== '/version')).toHaveLength(1)
    },
  )

  it('distinguishes unavailable reads, malformed results, and an unknown write receipt', async () => {
    let mode = 'unavailable'
    const fixture = await listen((_req, res) => {
      if (mode === 'unavailable') reply(res, { detail: `${AUTH} unsafe echo` }, 503)
      else if (mode === 'bad-json')
        res.writeHead(200, { 'content-type': 'application/json' }).end('{')
      else if (mode === 'truncated')
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"results":[')
      else reply(res, { results: 'this is not a recall result array' })
    })
    const client = fixture.client()
    await expect(client.recall(scope(), 'test', 3)).rejects.toMatchObject({
      kind: 'unavailable',
      message: 'Hindsight request failed (HTTP 503)',
    })
    await expect(client.retain(scope(), SOURCE, 'test', uuid(40))).rejects.toMatchObject({
      kind: 'unknown',
      message: 'Hindsight write outcome is unknown (HTTP 503)',
    })
    expect(
      fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/recall`),
    ).toHaveLength(1)
    expect(fixture.requests.filter(({ url }) => url.pathname === `${API}/memories`)).toHaveLength(1)
    for (const [index, next] of ['bad-json', 'truncated', 'bad-shape'].entries()) {
      mode = next
      // oxlint-disable-next-line no-await-in-loop -- Read first against this malformed reply.
      await expect(client.recall(scope(), 'test', 3)).rejects.toMatchObject({ kind: 'contract' })
      // oxlint-disable-next-line no-await-in-loop -- Keep the malformed reply fixed for the write.
      await expect(client.retain(scope(), SOURCE, 'test', uuid(41 + index))).rejects.toMatchObject({
        kind: 'unknown',
      })
    }
    expect(
      fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/recall`),
    ).toHaveLength(4)
    expect(fixture.requests.filter(({ url }) => url.pathname === `${API}/memories`)).toHaveLength(4)
  })

  it('fences a mutation before dispatch without fencing read-only POSTs', async () => {
    const superseded = new Error('remote claim is obsolete')
    const operationId = uuid(50)
    let fenced = false
    let observedFence = false
    const fixture = await listen((req, res) => {
      if (req.method === 'POST' && req.url.pathname === `${API}/memories/recall`) {
        reply(res, { results: [] })
      } else if (req.method === 'POST' && req.url.pathname === `${API}/memories`) {
        observedFence = fenced
        reply(res, {
          success: true,
          bank_id: 'test-bank',
          items_count: 1,
          async: true,
          operation_id: operationId,
        })
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    const rejecting = {
      ...scope(),
      beforeWrite: () => {
        throw superseded
      },
    }
    expect(await client.recall(rejecting, 'permitted query', 1)).toEqual([])
    await expect(client.retain(rejecting, SOURCE, 'obsolete body', operationId)).rejects.toBe(
      superseded,
    )
    const current = {
      ...scope(),
      beforeWrite: () => {
        fenced = true
      },
    }
    expect(await client.retain(current, SOURCE, 'current body', operationId)).toEqual({
      operationId,
    })
    expect(observedFence).toBe(true)
    expect(fixture.requests.filter(({ url }) => url.pathname === `${API}/memories`)).toHaveLength(1)
  })
  it('classifies connection refusal before a write as unavailable and a lost acknowledgement as unknown', async () => {
    const fixture = await listen((_req, res) => {
      res.destroy()
    })
    const client = fixture.client()
    await expect(client.retain(scope(), SOURCE, 'one write', uuid(51))).rejects.toMatchObject({
      kind: 'unknown',
    })
    expect(fixture.requests.filter(({ method }) => method === 'POST')).toHaveLength(1)
    await fixture.close()
    await expect(
      client.retain(scope(), SECOND, 'disconnected provider', uuid(52)),
    ).rejects.toMatchObject({ kind: 'unavailable' })
  })

  it('bounds a stalled body read and preserves the write ambiguity after headers', async () => {
    const fixture = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{')
    })
    const client = fixture.client(300)
    await expect(client.recall(scope(), undefined, 3)).rejects.toMatchObject({
      kind: 'unavailable',
    })
    await expect(client.retain(scope(), SOURCE, 'body deadline', uuid(61))).rejects.toMatchObject({
      kind: 'unknown',
    })
    expect(fixture.requests.filter(({ method }) => method === 'POST')).toHaveLength(1)
  })

  it('never issues a second request after caller cancellation and distinguishes cancellation after submission', async () => {
    const reached = Promise.withResolvers<void>()
    const fixture = await listen((_req, _res) => {
      reached.resolve()
    })
    const client = fixture.client()
    const caller = new AbortController()
    const reason = new Error('ordinary user cancellation')
    caller.abort(reason)
    await expect(client.recall(scope(TAG, caller.signal), undefined, 5)).rejects.toBe(reason)
    expect(fixture.requests).toEqual([])
    const writing = new AbortController()
    const submitted = client.retain(
      scope(TAG, writing.signal),
      SOURCE,
      'already submitted',
      uuid(71),
    )
    // Attach the rejection handler before aborting the call.
    const evidence = expect(submitted).rejects.toMatchObject({ kind: 'unknown' })
    await reached.promise
    writing.abort(reason)
    await evidence
    expect(fixture.requests.map(({ method }) => method)).toEqual(['GET', 'POST'])
  })

  it('preserves external-only write uncertainty on a committed 303 redirect without following it', async () => {
    const body = 'committed behind a redirect'
    const retained: unknown[] = []
    const fixture = await listen((req, res) => {
      if (req.method === 'POST' && req.url.pathname === `${API}/memories`) {
        retained.push(req.body)
        res.writeHead(303, { location: '/collect' }).end()
      } else unavailableRoute(req, res)
    })
    const directory = mkdtempSync(join(tmpdir(), 'legend-redirect-'))
    let service: MemoryService | undefined
    try {
      service = createMemoryService(directory, {
        provider: 'hindsight',
        options: { url: fixture.url, bank: 'test-bank', apiKey: AUTH, singleTagGuard: true },
        fallback: false,
      })
      const ctx = {
        space: 'project',
        binding: 'directory',
        canWrite: true,
        signal: new AbortController().signal,
        check: () => undefined,
        verify: async () => undefined,
      }
      const result = await service.execute(ctx, { action: 'retain', text: body })
      expect(result).toMatchObject({ source: 'hindsight', status: 'pending_verify' })
      expect(retained).toEqual([
        expect.objectContaining({
          async: true,
          items: [expect.objectContaining({ content: body })],
        }),
      ])
      expect(fixture.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
        ['GET', '/version'],
        ['POST', `${API}/memories`],
      ])
    } finally {
      service?.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each([303, 307])(
    'does not forward query text or credentials on HTTP %i redirects',
    async (status) => {
      const redirect = await listen(unavailableRoute)
      const fixture = await listen((_req, res) => {
        res.writeHead(status, { location: `${redirect.url}/collect` }).end()
      })
      await expect(
        fixture.client().recall(scope(), 'do not forward this', 3),
      ).rejects.toMatchObject({
        kind: 'rejected',
      })
      expect(redirect.requests).toEqual([])
    },
  )
})
