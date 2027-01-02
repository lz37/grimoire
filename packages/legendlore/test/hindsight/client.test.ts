import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, assert, describe, expect, it } from 'vitest'

import { memorySpace, protocolTag } from '#legendlore/common/spaces'
import { createMemoryService, MemoryError } from '#legendlore/index'
import { HindsightClient } from '#legendlore/providers/hindsight/client'

import { FEATURES, list, loopback, reply } from './http-fixture.js'

import type { ServerResponse } from 'node:http'

import type {
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceVersion,
} from '#legendlore/common/remote'
import type { MemoryService } from '#legendlore/index'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'

import type { Handler, Request } from './http-fixture.js'

// Wire fixtures exercise the SDK's REST requests, not a fake provider client.
const API = '/v1/default/banks/test-bank'
const TAG = 'project:/github.com/team/app'
const OTHER = 'node:test-machine'
const MANAGED_TAGS = [TAG, 'harness:grimoire', protocolTag]
const AUTH = 'fixture-token'
const BEFORE = '2026-06-04T10:01:02.123450+00:00'
const AFTER = '2026-06-04T10:01:02.123451+00:00'
const LATEST = '2026-06-04T10:01:02.123452+00:00'
const SOURCE: SourceVersion = { id: 'source-one', revision: 'input-1', space: TAG }
const SECOND: SourceVersion = { id: 'source-two', revision: 'input-2', space: TAG }

function uuid(n: number): string {
  return `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function scope(tag = TAG, signal = new AbortController().signal): RemoteScope {
  return { key: tag, signal, check: () => undefined, verify: async () => undefined }
}

function managedScope(source: SourceVersion): RemoteScope {
  return {
    ...scope(source.space),
    manage: true,
    owns: ({ id, revision }) => id === source.id && revision === source.revision,
  }
}

function reference(record: RemoteRecord): RemoteReference {
  const { id, kind, space, revision, sources, displayOnly } = record
  assert(revision !== undefined && !displayOnly, 'expected a current management reference')
  return { id, kind, space, revision, sources }
}

const stops: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()))
})

async function listen(handle: Handler, version?: (() => unknown) | null, features?: () => unknown) {
  const fixture = await loopback(
    (request, response) => {
      const bank = /^\/v1\/default\/banks\/([^/]+)\/config$/u.exec(request.url.pathname)?.[1]
      if (request.method === 'GET' && bank !== undefined) {
        reply(response, { bank_id: bank, config: {} })
      } else handle(request, response)
    },
    version,
    features,
  )
  stops.push(fixture.close)
  const client = (timeoutMs?: number, autoRecall?: HindsightConnection['autoRecall']) =>
    new HindsightClient({
      url: fixture.url,
      bank: 'test-bank',
      apiKey: AUTH,
      timeoutMs,
      autoRecall,
    })
  return { ...fixture, client }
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
    tags: MANAGED_TAGS,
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
    tags: MANAGED_TAGS,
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
        { provider: 'hindsight', options: { ...options, fallback: false } },
      ]) {
        expect(() => createMemoryService(directory, config)).toThrow(MemoryError)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each(['singleTagGuard', 'rawlessBankGuard', 'bankMode', 'provisionBanks'])(
    'tells operators to remove even a disabled %s',
    (field) => {
      const directory = mkdtempSync(join(tmpdir(), 'legend-retired-option-'))
      try {
        expect(() =>
          createMemoryService(directory, {
            provider: 'hindsight',
            options: { url: 'http://127.0.0.1:9', bank: 'test-bank', [field]: false },
          }),
        ).toThrow(`Remove memory.options.${field}`)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  )

  it('keeps one external data domain across credentials and never falls back to a local store', async () => {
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
      options: { url: fixture.url, bank: 'test-bank' },
    }
    const ctx = {
      space: TAG,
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
      await expect(service.execute(reader, recall)).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'unavailable' },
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

describe('Hindsight HTTP adapter', () => {
  it.each(['1.2.0', '1.3.1', '1.4.1', 'custom-build', undefined])(
    'uses verified facts and observations regardless of the advertised release (%s)',
    async (version) => {
      const source = fact(1, SOURCE, 'current fact')
      const derived = observation(2, 'supported summary', [source.id])
      const foreign = { ...fact(3, SECOND, 'foreign fact'), tags: [OTHER] }
      const fixture = await listen(
        (req, res) => list(req, res, [derived, foreign, source]),
        () => version,
      )
      const records = await fixture.client().recall(scope(), undefined, 3)
      expect(records.map(({ id }) => id)).toEqual([derived.id, source.id])
      expect(
        fixture.requests.every(({ authorization }) => authorization === `Bearer ${AUTH}`),
      ).toBe(true)
    },
  )

  it.each([401, 403, 503])('stops before sending a memory on discovery HTTP %i', async (status) => {
    const fixture = await listen((_req, res) => reply(res, {}, status), null)
    await expect(
      fixture.client().retain(scope(), SOURCE, 'private text', uuid(100)),
    ).rejects.toMatchObject({
      kind: status === 503 ? 'unavailable' : 'rejected',
    })
    expect(fixture.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
      ['GET', '/version'],
    ])
  })

  it.each([
    ['disabled', { ...FEATURES, observations: false }],
    ['missing features', undefined],
    ['missing flag', {}],
    ['non-boolean flag', { observations: 'true' }],
    ['missing endpoint', null],
  ] as const)(
    'returns only facts with %s even if a stray observation is returned',
    async (_, features) => {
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
                  tags: sourceFact.tags,
                  document_id: SOURCE.id,
                  metadata: sourceFact.metadata,
                },
              ],
            })
          } else if (req.method === 'GET' && req.url.pathname === `${API}/memories/list`) {
            list(req, res, [stray, sourceFact])
          } else unavailableRoute(req, res)
        },
        features === null ? null : undefined,
        () => features,
      )
      const client = new HindsightClient({ url: fixture.url, bank: 'test-bank' })
      const recent = await client.recall(scope(), undefined, 2)
      expect(recent.map(({ id }) => id)).toEqual([sourceFact.id])
      const ranked = await client.recall(scope(), 'facts only', 2)
      expect(ranked.map(({ id }) => id)).toEqual([sourceFact.id])
      expect(fixture.requests.find(({ method }) => method === 'POST')?.body).toMatchObject({
        types: ['world', 'experience'],
        tags: [TAG],
        tags_match: 'any_strict',
      })
    },
  )

  it.each(['', '   ', '*'])('does not turn scope %j into a remote query', async (tag) => {
    const fixture = await listen(unavailableRoute)
    const client = fixture.client()
    await expect(client.recall(scope(tag), 'forbidden query', 5)).rejects.toMatchObject({
      kind: 'rejected',
    })
    expect(fixture.requests).toEqual([])
  })

  it.each([10_000, 100_000])('uses one cold rank for a %i-row Bank', async (size) => {
    const managed = fact(size - 1, SOURCE, 'managed memory near the end')
    const native = {
      ...fact(size - 2, SECOND, 'old tagged journal entry'),
      document_id: 'notes/journal',
      tags: [TAG],
      metadata: { category: 'history' },
      mentioned_at: undefined,
    }
    const derived = observation(size - 3, 'related synthesis', [managed.id])
    const tail = [derived, native, managed]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall`) {
        reply(res, {
          results: [
            {
              ...derived,
              type: 'observation',
              source_fact_ids: [managed.id],
              mentioned_at: BEFORE,
            },
            { ...native, id: uuid(1), tags: [OTHER], type: 'experience' },
            { ...native, type: 'experience' },
            { ...native, text: 'duplicate must not consume the limit', type: 'experience' },
            { ...native, id: uuid(2), tags: [], type: 'world' },
            { ...managed, type: 'world' },
          ],
          source_facts: { untrusted: { text: 'must not be projected' } },
        })
      } else if (req.url.pathname === `${API}/memories/list`) {
        // The fixture materializes list rows only if a regression requests a page.
        const { limit, offset } = params(req)
        const start = Number(offset)
        const items = Array.from({ length: Math.min(Number(limit), size - start) }, (_, index) => {
          const row = start + index
          return tail[row - (size - tail.length)] ?? fact(row + size, SECOND, `earlier row ${row}`)
        })
        reply(res, { items, offset: start, limit: Number(limit), total: size })
      } else unavailableRoute(req, res)
    })
    expect(await fixture.client().recall(scope(), 'tail fixture', 3)).toEqual([
      {
        kind: 'observation',
        id: derived.id,
        space: TAG,
        text: derived.text,
        time: BEFORE,
        sources: [],
        unresolvedFactIds: [managed.id],
        displayOnly: true,
      },
      {
        kind: 'fact',
        id: native.id,
        space: TAG,
        text: native.text,
        externalDocument: 'notes/journal',
        sources: [],
        displayOnly: true,
      },
      {
        kind: 'fact',
        id: managed.id,
        space: TAG,
        text: managed.text,
        time: BEFORE,
        sources: [SOURCE],
        displayOnly: true,
      },
    ])
    const requests = fixture.requests.filter(({ url }) => url.pathname.startsWith(`${API}/`))
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      `${API}/config`,
      `${API}/memories/recall`,
    ])
    expect(requests.at(-1)?.body).toEqual({
      query: 'tail fixture',
      tags: [TAG],
      tags_match: 'any_strict',
      prefer_observations: false,
      include: { entities: null, chunks: null, source_facts: null },
    })
  })

  it('adds retrieval tuning only to automatic ranked requests', async () => {
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall`) reply(res, { results: [] })
      else unavailableRoute(req, res)
    })
    const tuned = fixture.client(undefined, {
      budget: 'low',
      maxTokens: 90,
      rerank: { dedup: false },
    })
    const noRerank = fixture.client(undefined, { rerank: {} })
    const automatic = { ...scope(), automatic: true }
    await tuned.recall(automatic, 'automatic', 3)
    await tuned.recall(scope(), 'manual', 3)
    await noRerank.recall(automatic, 'default', 3)
    const tuning = fixture.requests.filter(({ method }) => method === 'POST')
    expect(tuning[0]?.body).toMatchObject({
      query: 'automatic',
      budget: 'low',
      max_tokens: 90,
      rerank: { dedup: false },
    })
    for (const request of tuning.slice(1)) {
      expect(request.body).not.toHaveProperty('budget')
      expect(request.body).not.toHaveProperty('max_tokens')
      expect(request.body).not.toHaveProperty('rerank')
    }
  })

  it('never recalls a damaged managed fact as native in standalone mode', async () => {
    const native = {
      ...fact(61, SOURCE, 'tagged native note'),
      document_id: 'history/native-notes',
      metadata: { category: 'history' },
      tags: [TAG, OTHER, 'harness:omp'],
    }
    const stripped = { ...fact(62, SECOND, 'stripped managed source'), metadata: undefined }
    const wrongProtocol = {
      ...fact(63, SECOND, 'unrecognized managed source'),
      tags: [TAG, 'protocol:legendlore:v2'],
    }
    const rows = [stripped, wrongProtocol, native]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall`) {
        reply(res, { results: rows.map((row) => ({ ...row, type: row.fact_type })) })
      } else if (req.url.pathname === `${API}/memories/list`) {
        list(req, res, rows)
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    const full = memorySpace([TAG, OTHER])
    const recent = await client.recall(scope(), undefined, 3)
    expect(recent).toMatchObject([
      {
        id: native.id,
        text: native.text,
        space: full,
        sources: [],
        externalDocument: native.document_id,
        displayOnly: true,
      },
    ])
    const ranked = await client.recall(scope(), 'native note', 3)
    expect(ranked).toEqual([
      {
        id: native.id,
        text: native.text,
        space: full,
        kind: 'fact',
        time: BEFORE,
        sources: [],
        externalDocument: native.document_id,
        displayOnly: true,
      },
    ])
    await expect(
      client.forget(scope(full), { ...recent[0], revision: BEFORE }),
    ).rejects.toMatchObject({ kind: 'rejected' })
    expect(fixture.requests.some(({ method }) => method === 'PATCH')).toBe(false)
  })

  it.each([undefined, 'ranked intersection'])(
    'does not widen selection to resolve observation support (%s)',
    async (query) => {
      const both = { ...fact(64, SOURCE, 'matches both tags'), tags: [...MANAGED_TAGS, OTHER] }
      const subset = fact(65, SECOND, 'not in the intersection')
      const synthesis = { ...observation(66, 'shared synthesis', [subset.id]), tags: [TAG, OTHER] }
      const fixture = await listen((req, res) => {
        if (req.url.pathname === `${API}/memories/recall`) {
          reply(res, {
            results: [
              { ...synthesis, type: 'observation', source_fact_ids: [subset.id] },
              { ...subset, type: 'world' },
              { ...both, type: 'world' },
            ],
          })
        } else if (req.url.pathname === `${API}/memories/list`) {
          list(req, res, [synthesis, subset, both])
        } else unavailableRoute(req, res)
      })
      const selection = memorySpace([TAG, OTHER])
      expect(
        await fixture.client().recall({ ...scope(selection), match: 'all' }, query, 2),
      ).toMatchObject([
        {
          id: synthesis.id,
          space: selection,
          unresolvedFactIds: [subset.id],
          sources: [],
          displayOnly: true,
        },
        { id: both.id, space: selection, displayOnly: true },
      ])
      const reads = fixture.requests.filter(({ url }) =>
        url.pathname.startsWith(`${API}/memories/`),
      )
      for (const req of reads) {
        if (req.method === 'GET') {
          expect(req.url.searchParams.getAll('tags')).toEqual([OTHER, TAG])
          expect(req.url.searchParams.get('tags_match')).toBe('all_strict')
          expect(req.url.searchParams.has('document_id')).toBe(false)
        } else {
          expect(req.body).toMatchObject({ tags: [OTHER, TAG], tags_match: 'all_strict' })
        }
      }
      expect(reads.map(({ method }) => method)).toEqual(
        query === undefined ? ['GET', 'GET'] : ['POST'],
      )
    },
  )

  it('continues recent recall when the service lowers the requested page size', async () => {
    const rows = [fact(65, SOURCE, 'first'), fact(66, SECOND, 'second')]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/list`) {
        const offset = Number(params(req).offset)
        reply(res, { items: [rows[offset]], total: rows.length, limit: 1, offset })
      } else unavailableRoute(req, res)
    })
    const result = await fixture.client().recall(scope(), undefined, 2)
    expect(result.map(({ text }) => text)).toEqual(['first', 'second'])
  })

  it.each([200, 503])(
    'never succeeds with partial recent results before a broken page (HTTP %i)',
    async (status) => {
      const fixture = await listen((req, res) => {
        if (req.url.pathname !== `${API}/memories/list`) {
          unavailableRoute(req, res)
          return
        }
        const offset = Number(params(req).offset)
        if (offset === 0)
          reply(res, { items: [fact(67, SOURCE, 'first page')], total: 5, limit: 1, offset })
        else reply(res, { items: [], total: 5, limit: 1, offset }, status)
      })
      await expect(fixture.client().recall(scope(), undefined, 5)).rejects.toMatchObject({
        kind: status === 200 ? 'contract' : 'unavailable',
      })
    },
  )

  it('fills recent and ranked results past foreign, suppressed and duplicate rows', async () => {
    const suppressed = fact(71, SOURCE, 'quarantined fact')
    const eligible = fact(72, SECOND, 'eligible fact')
    const long = fact(73, SECOND, 'long memory '.repeat(1024))
    const historical = {
      ...fact(74, SECOND, 'historical note'),
      tags: [TAG],
      metadata: {},
      updated_at: undefined,
      mentioned_at: undefined,
    }
    const foreign = { ...fact(75, SECOND, 'a different semantic space'), tags: [OTHER] }
    const dependent = observation(76, 'depends on the suppressed item', [suppressed.id])
    const rows = [
      foreign,
      suppressed,
      eligible,
      { ...eligible, text: 'duplicate' },
      dependent,
      long,
      historical,
    ]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall`) {
        reply(res, {
          results: rows.map((row) => ({
            ...row,
            type: row.fact_type,
            source_fact_ids: row.source_memory_ids,
          })),
        })
      } else if (req.url.pathname === `${API}/memories/list`) {
        const offset = Number(params(req).offset)
        const limit = Math.min(2, Number(params(req).limit))
        reply(res, { items: rows.slice(offset, offset + limit), total: rows.length, offset, limit })
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    const accept = ({ id, unresolvedFactIds }: RemoteRecord) =>
      id !== suppressed.id && !unresolvedFactIds?.includes(suppressed.id)
    const recent = await client.recall(scope(), undefined, 3, accept)
    const ranked = await client.recall(scope(), 'three eligible results', 3, accept)
    for (const records of [recent, ranked]) {
      expect(records.map(({ id, text }) => [id, text])).toEqual(
        [eligible, long, historical].map(({ id, text }) => [id, text]),
      )
      expect(records.at(-1)).not.toHaveProperty('revision')
      expect(records.at(-1)).not.toHaveProperty('time')
    }
    const requests = fixture.requests.filter(({ url }) => url.pathname === `${API}/memories/list`)
    expect(requests.map(({ url }) => url.searchParams.get('offset'))).toEqual(['0', '2', '4', '6'])
  })

  it('only completes owned ranked facts, sharing one strict document lookup with siblings', async () => {
    const owned = fact(78, SOURCE, 'corrected own text', AFTER)
    const sibling = fact(79, SOURCE, 'sibling fact', LATEST)
    const other = fact(80, SECOND, 'a source this writer does not own')
    const wider = { ...fact(81, SOURCE, 'scope is not exact'), tags: [TAG, OTHER, protocolTag] }
    const unranked = fact(88, SOURCE, 'unranked document sibling', AFTER)
    const tail = fact(89, SECOND, 'ranked below the result limit')
    const ranked = [{ ...owned, text: 'outdated rank text' }, owned, other, wider, sibling, tail]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/recall`) {
        reply(res, {
          results: ranked.map(({ id, text, document_id, metadata, tags }) => ({
            id,
            text,
            type: 'world',
            document_id,
            metadata,
            tags,
          })),
        })
      } else if (req.url.pathname === `${API}/memories/list`) {
        list(req, res, [owned, sibling, unranked])
      } else unavailableRoute(req, res)
    })
    const dependencies: RemoteRecord[] = []
    const managed: RemoteScope = {
      ...managedScope(SOURCE),
      observe: (record) => dependencies.push(record),
    }
    const accept = ({ id, revision }: RemoteRecord) => id !== owned.id || revision === AFTER
    expect(await fixture.client().recall(managed, 'management lookup', 4, accept)).toMatchObject([
      { id: owned.id, text: owned.text, revision: AFTER, sources: [SOURCE] },
      { id: other.id, displayOnly: true, sources: [SECOND] },
      { id: wider.id, displayOnly: true },
      { id: sibling.id, text: sibling.text, revision: LATEST, sources: [SOURCE] },
    ])
    expect(dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: unranked.id, revision: AFTER, sources: [SOURCE] }),
        expect.objectContaining({ id: tail.id, sources: [SECOND] }),
      ]),
    )
    expect(dependencies.filter(({ displayOnly }) => displayOnly !== true)).toEqual([])
    const supplemental = fixture.requests.filter(
      ({ url }) =>
        url.pathname.startsWith(`${API}/`) &&
        !['config', 'recall'].some((suffix) => url.pathname.endsWith(`/${suffix}`)),
    )
    expect(supplemental.map(({ url }) => url.pathname)).toEqual([`${API}/memories/list`])
    expect(params(supplemental[0])).toMatchObject({
      document_id: SOURCE.id,
      tags: TAG,
      tags_match: 'all_strict',
    })
  })

  it.each(['missing', 'wrong source', 503, 403] as const)(
    'does not issue a management reference after supplemental lookup %s',
    async (defect) => {
      const owned = fact(82, SOURCE, 'readable ranked fact')
      const fixture = await listen((req, res) => {
        if (req.url.pathname === `${API}/memories/recall`) {
          reply(res, { results: [{ ...owned, type: 'world' }] })
        } else if (req.url.pathname === `${API}/memories/list`) {
          if (typeof defect === 'number') reply(res, {}, defect)
          else
            list(req, res, defect === 'missing' ? [] : [{ ...owned, tags: [...owned.tags, OTHER] }])
        } else unavailableRoute(req, res)
      })
      const result = fixture.client().recall(managedScope(SOURCE), 'optional proof unavailable', 1)
      if (defect === 403) await expect(result).rejects.toMatchObject({ kind: 'rejected' })
      else {
        expect(await result).toEqual([
          {
            id: owned.id,
            kind: 'fact',
            space: TAG,
            text: owned.text,
            time: BEFORE,
            sources: [SOURCE],
            displayOnly: true,
            managementIncomplete: true,
          },
        ])
      }
    },
  )

  it.each([false, true])(
    'does not count an observation contradicted later on its recent page (manage: %s)',
    async (manage) => {
      const supporting = fact(86, SOURCE, 'revised support', AFTER)
      const obsolete = observation(87, 'outdated observation', [supporting.id], BEFORE)
      const next = fact(88, SECOND, 'next eligible result')
      const fixture = await listen((req, res) => {
        if (req.url.pathname === `${API}/memories/list`)
          list(req, res, [obsolete, supporting, next])
        else unavailableRoute(req, res)
      })
      const client = fixture.client()
      const result = await client.recall(manage ? managedScope(SOURCE) : scope(), undefined, 2)
      expect(result.map(({ id }) => id)).toEqual([supporting.id, next.id])
      const requests = fixture.requests.filter(({ url }) =>
        url.pathname.startsWith(`${API}/memories/`),
      )
      expect(
        requests.map(({ url }) => [url.searchParams.get('offset'), url.searchParams.get('limit')]),
      ).toEqual([
        ['0', '2'],
        ['2', '1'],
      ])
      expect(requests.some(({ url }) => url.searchParams.has('document_id'))).toBe(false)
    },
  )

  it('keeps complete recent observation proof without paging for unavailable support', async () => {
    const supporting = fact(83, SOURCE, 'supporting fact')
    const sibling = fact(84, SOURCE, 'related support', AFTER)
    const derived = observation(85, 'recent observation', [supporting.id, sibling.id])
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/memories/list`)
        list(req, res, [derived, supporting, sibling])
      else unavailableRoute(req, res)
    })
    const client = fixture.client()
    expect(await client.recall(managedScope(SOURCE), undefined, 1)).toEqual([
      {
        id: derived.id,
        kind: 'observation',
        revision: LATEST,
        space: TAG,
        time: BEFORE,
        text: derived.text,
        displayOnly: true,
        sources: [],
        unresolvedFactIds: [supporting.id, sibling.id],
      },
    ])
    const [proved] = await client.recall(managedScope(SOURCE), undefined, 3)
    expect(reference(proved)).toMatchObject({
      kind: 'observation',
      revision: LATEST,
      sources: [SOURCE],
    })
    expect(proved.proof).toEqual([
      { id: supporting.id, revision: BEFORE, space: TAG, sourceId: SOURCE.id },
      { id: sibling.id, revision: AFTER, space: TAG, sourceId: SOURCE.id },
    ])
    expect(proved.unresolvedFactIds).toBeUndefined()
    const requests = fixture.requests.filter(({ url }) =>
      url.pathname.startsWith(`${API}/memories/`),
    )
    expect(
      requests.map(({ url }) => [url.searchParams.get('offset'), url.searchParams.get('limit')]),
    ).toEqual([
      ['0', '1'],
      ['0', '3'],
    ])
    expect(requests.some(({ url }) => url.searchParams.has('document_id'))).toBe(false)
  })

  it('returns an accepted receipt separately from processing, no facts, success, failure, or unknown', async () => {
    const OP = uuid(100)
    let state = 'pending'
    let docs: unknown[] = [document(SOURCE, 0)]
    const stored = fact(14, SOURCE, 'searchable fact')
    const sibling = fact(15, SOURCE, 'searchable sibling')
    let facts = [stored, { ...sibling, tags: [...MANAGED_TAGS, OTHER] }]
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
          tags: MANAGED_TAGS,
          observation_scopes: [[TAG]],
        },
      ],
    })
    expect(await client.status(scope(), SOURCE, OP)).toBe('processing')
    expect(fixture.requests.some(({ url }) => url.pathname === `${API}/documents`)).toBe(false)
    state = 'completed'
    expect(await client.status(scope(), SOURCE, OP)).toBe('no_facts')
    docs = [document(SOURCE, 2)]
    expect(await client.status(scope(), SOURCE, OP)).toBe('unknown')
    facts = [stored, sibling]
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
      expect(params(req)).toMatchObject({ tags: TAG, tags_match: 'all_strict', q: SOURCE.id })
    }
    expect(fixture.requests.some(({ url }) => url.searchParams.has('include_payload'))).toBe(false)
  })

  it('proves a document from the scoped list when a capped search omits it', async () => {
    const OP = uuid(110)
    const mentions = [1, 2].map((n) =>
      document({ id: `mention-${n}`, revision: 'other' }, 0, ['original_text']),
    )
    const decoys = [
      { ...document(SOURCE, 0), bank_id: 'other-bank' },
      { ...document(SOURCE, 0), tags: [...MANAGED_TAGS, OTHER] },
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
      expect(params(request)).toMatchObject({ tags: TAG, tags_match: 'all_strict' })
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
    const managed = managedScope(SOURCE)
    const [derived, old] = await client.recall(managed, undefined, 5)
    await expect(
      client.edit(scope(), reference(derived), 'cannot edit an observation'),
    ).rejects.toMatchObject({ kind: 'rejected' })
    await client.edit(scope(), reference(old), 'corrected text')
    await expect(
      client.edit(scope(), reference(old), 'would overwrite the edit'),
    ).rejects.toMatchObject({
      kind: 'conflict',
    })
    const current = await client.recall(managed, undefined, 5)
    expect(current).toMatchObject([
      { text: 'corrected text', revision: AFTER },
      { text: sibling.text, revision: BEFORE },
    ])
    await client.forget(scope(), reference(current[0]))
    expect((await client.recall(scope(), undefined, 5)).map(({ text }) => text)).toEqual([
      obsolete.text,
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
      { ...archived, tags: [...MANAGED_TAGS, OTHER] },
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
        tags_match: 'all_strict',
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
    let docTags = [...MANAGED_TAGS, OTHER]
    let factTags = [...MANAGED_TAGS, OTHER]
    const fixture = await listen((req, res) => {
      if (req.url.pathname === `${API}/documents` && req.method === 'GET') {
        list(req, res, [{ ...document(SOURCE, 1), tags: docTags }])
      } else if (req.url.pathname === `${API}/memories/list` && req.method === 'GET') {
        list(req, res, [{ ...original, tags: factTags }])
      } else unavailableRoute(req, res)
    })
    const client = fixture.client()
    await expect(client.deleteSource(scope(), SOURCE)).rejects.toMatchObject({ kind: 'not_found' })
    docTags = MANAGED_TAGS
    await expect(client.forget(scope(), item)).rejects.toMatchObject({ kind: 'not_found' })
    factTags = MANAGED_TAGS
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
          ['/version', `${API}/config`, `${API}/documents`, `${API}/memories/list`].includes(
            url.pathname,
          ),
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
    const tag = 'project:test %#?'
    const source: SourceVersion = { id: 'source id %#? & one', revision: 'input-1' }
    const scoped = { ...document(source, 1), tags: [tag, protocolTag] }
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
    const calls = fixture.requests.filter(({ url }) => url.pathname.startsWith(`${API}/documents`))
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
      expect(fixture.requests.filter(({ method }) => method === 'POST')).toHaveLength(1)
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
    expect(fixture.requests.map(({ method }) => method)).toEqual(['GET', 'GET', 'POST'])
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
        options: { url: fixture.url, bank: 'test-bank', apiKey: AUTH },
      })
      const ctx = {
        space: TAG,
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
        ['GET', `${API}/config`],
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
