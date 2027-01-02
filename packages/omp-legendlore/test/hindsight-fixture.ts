import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

import { createMemoryService } from 'legendlore'

import { memoryOptions } from '#omp-legendlore/config'

import type { ServerResponse } from 'node:http'

import type { MemoryService } from 'legendlore'

import type { OmpLegendConfig } from '#omp-legendlore/config'

export interface RecordedRequest {
  readonly method: string
  readonly pathname: string
  readonly query: URLSearchParams
  readonly body: unknown
  readonly authorization: string | undefined
}

export interface FixtureFact {
  readonly id: string
  text: string
  readonly fact_type: 'world' | 'experience' | 'observation'
  readonly document_id: string
  readonly metadata: Record<string, string>
  tags: string[]
  state: 'valid' | 'invalidated'
  updated_at: string
  mentioned_at: string
  edited_at?: string
  invalidated_at?: string
  source_memory_ids?: string[]
}

interface FixtureBank {
  name: string
  readonly facts: Map<string, FixtureFact>
  readonly operations: Set<string>
}

export interface HindsightFixture {
  readonly url: string
  readonly requests: RecordedRequest[]
  readonly banks: Map<string, FixtureBank>
  readonly retained: Array<{
    bankId: string
    sourceId: string
    operationId: string
    metadata: Record<string, string>
  }>
  readonly deleted: string[]
  readonly control: {
    offline: boolean
    documentPageSize?: number
    before?: (request: RecordedRequest, response: ServerResponse) => boolean
  }
  close(): Promise<void>
  open(directory: string, config: OmpLegendConfig): MemoryService
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function reply(response: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

function page(
  request: RecordedRequest,
  response: ServerResponse,
  entries: readonly unknown[],
  pageSize?: number,
): void {
  const limit = Number(request.query.get('limit') ?? '10')
  const offset = Number(request.query.get('offset') ?? '0')
  reply(response, {
    items: entries.slice(offset, offset + Math.min(limit, pageSize ?? limit)),
    total: entries.length,
    limit,
    offset,
  })
}

function factPayload(fact: FixtureFact): Record<string, unknown> {
  return {
    id: fact.id,
    text: fact.text,
    type: fact.fact_type,
    fact_type: fact.fact_type,
    tags: fact.tags,
    state: fact.state,
    updated_at: fact.updated_at,
    mentioned_at: fact.mentioned_at,
    document_id: fact.document_id,
    metadata: fact.metadata,
    ...(fact.edited_at === undefined ? {} : { edited_at: fact.edited_at }),
    ...(fact.invalidated_at === undefined ? {} : { invalidated_at: fact.invalidated_at }),
    ...(fact.source_memory_ids === undefined ? {} : { source_memory_ids: fact.source_memory_ids }),
  }
}

function emptyBank(name: string): FixtureBank {
  return { name, facts: new Map(), operations: new Set() }
}

export async function hindsightFixture(bankName = 'test-bank'): Promise<HindsightFixture> {
  const banks = new Map<string, FixtureBank>()
  banks.set(bankName, emptyBank(bankName))
  const requests: RecordedRequest[] = []
  const retained: HindsightFixture['retained'] = []
  const deleted: string[] = []
  const control: HindsightFixture['control'] = { offline: false }
  let clock = Date.parse('2027-01-01T00:00:00.000Z')
  const nextTimestamp = (): string => {
    clock += 1000
    return new Date(clock).toISOString()
  }

  const server = createServer((req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    req.on('data', (chunk: string) => {
      raw += chunk
    })
    req.on('end', () => {
      if (req.url === undefined || req.method === undefined) {
        res.writeHead(400).end()
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      let body: unknown
      if (raw !== '') {
        try {
          body = JSON.parse(raw)
        } catch {
          reply(res, { error: 'invalid json' }, 400)
          return
        }
      }
      const request: RecordedRequest = {
        method: req.method,
        pathname: url.pathname,
        query: url.searchParams,
        body,
        authorization: req.headers.authorization,
      }
      requests.push(request)
      if (control.offline) {
        reply(res, { error: 'synthetic offline' }, 503)
        return
      }
      if (control.before?.(request, res) === true) return
      if (request.method === 'GET' && request.pathname === '/version') {
        reply(res, { api_version: '1.3.0', features: FEATURES })
        return
      }
      if (request.method === 'GET' && request.pathname === '/v1/default/banks') {
        const q = request.query.get('q') ?? ''
        const limit = Number(request.query.get('limit') ?? '100')
        const offset = Number(request.query.get('offset') ?? '0')
        const found = [...banks.entries()]
          .filter(([bankId, data]) => {
            const haystack = [bankId, data.name]
            for (const fact of data.facts.values()) {
              for (const tag of fact.tags) haystack.push(tag)
            }
            return q === '' || haystack.some((entry) => entry.includes(q))
          })
          .map(([bankId, data]) => ({ bank_id: bankId, name: data.name }))
        reply(res, {
          banks: found.slice(offset, offset + limit),
          total: found.length,
          offset,
          limit,
        })
        return
      }
      const bankMatch = /^\/v1\/default\/banks\/([^/]+)(\/.*)?$/u.exec(request.pathname)
      if (bankMatch === null) {
        reply(res, {}, 404)
        return
      }
      const bankId = decodeURIComponent(bankMatch[1] ?? '')
      const route = bankMatch[2] ?? ''
      let bank = banks.get(bankId)
      if (request.method === 'PUT' && route === '') {
        if (!isRecord(body)) {
          reply(res, { error: 'invalid bank' }, 400)
          return
        }
        bank = bank ?? emptyBank(bankId)
        if (typeof body.name === 'string') bank.name = body.name
        banks.set(bankId, bank)
        reply(res, { bank_id: bankId, name: bank.name })
        return
      }
      if (bank === undefined) {
        reply(res, {}, 404)
        return
      }
      if (request.method === 'GET' && route === '/config') {
        reply(res, { bank_id: bankId, config: { store_document_text: false }, overrides: {} })
        return
      }
      if (request.method === 'POST' && route === '/memories') {
        const operationId = field(body, 'operation_id')
        const items = field(body, 'items')
        if (typeof operationId !== 'string' || !Array.isArray(items) || items.length !== 1) {
          reply(res, { error: 'invalid retain' }, 400)
          return
        }
        const input: unknown = items[0]
        const sourceId = field(input, 'document_id')
        const content = field(input, 'content')
        const tagsValue = field(input, 'tags')
        const metadataValue = field(input, 'metadata')
        if (
          typeof sourceId !== 'string' ||
          typeof content !== 'string' ||
          !Array.isArray(tagsValue) ||
          !tagsValue.every((tag) => typeof tag === 'string') ||
          !isRecord(metadataValue)
        ) {
          reply(res, { error: 'invalid retain item' }, 400)
          return
        }
        const metadata: Record<string, string> = {}
        for (const [key, value] of Object.entries(metadataValue)) {
          if (typeof value !== 'string') {
            reply(res, { error: 'invalid metadata' }, 400)
            return
          }
          metadata[key] = value
        }
        const tags = tagsValue
        const timestamp = nextTimestamp()
        const fact: FixtureFact = {
          id: randomUUID(),
          text: content,
          fact_type: 'world',
          document_id: sourceId,
          metadata,
          tags,
          state: 'valid',
          updated_at: timestamp,
          mentioned_at: timestamp,
        }
        bank.facts.set(fact.id, fact)
        bank.operations.add(operationId)
        retained.push({ bankId, sourceId, operationId, metadata })
        reply(res, {
          success: true,
          bank_id: bankId,
          async: true,
          items_count: 1,
          operation_id: operationId,
        })
        return
      }
      const bodyTags = field(body, 'tags')
      const tags = [
        ...request.query.getAll('tags'),
        ...(Array.isArray(bodyTags) ? bodyTags : []).filter((tag) => typeof tag === 'string'),
      ]
      const taggedRoute =
        (request.method === 'POST' && route === '/memories/recall') ||
        (request.method === 'GET' && (route === '/memories/list' || route === '/documents'))
      let scoped: FixtureFact[] = []
      if (taggedRoute) {
        const match = field(body, 'tags_match') ?? request.query.get('tags_match')
        const unfilteredDocumentList =
          route === '/documents' &&
          tags.length === 0 &&
          request.query.get('time_field') === 'created_at'
        if (unfilteredDocumentList) {
          scoped = [...bank.facts.values()]
        } else {
          if (
            tags.length === 0 ||
            tags.some((tag) => tag.trim() === '' || tag.includes('*')) ||
            (match !== 'all_strict' && match !== 'any_strict')
          ) {
            reply(res, { error: 'explicit strict semantic tag scope is required' }, 400)
            return
          }
          if (
            match !== 'all_strict' &&
            (route === '/documents' || request.query.has('document_id'))
          ) {
            reply(res, { error: 'document proof requires all source tags' }, 400)
            return
          }
          scoped = [...bank.facts.values()].filter((fact) =>
            match === 'all_strict'
              ? tags.every((tag) => fact.tags.includes(tag))
              : tags.some((tag) => fact.tags.includes(tag)),
          )
        }
      }
      if (request.method === 'POST' && route === '/memories/recall') {
        const query = field(body, 'query')
        const terms =
          typeof query === 'string' ? (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) : []
        reply(res, {
          results: scoped
            .filter(
              (fact) =>
                fact.state === 'valid' &&
                terms.some((term) => fact.text.toLowerCase().includes(term)),
            )
            .map((fact) => factPayload(fact)),
        })
        return
      }
      if (request.method === 'GET' && route === '/memories/list') {
        const state = request.query.get('state')
        const documentId = request.query.get('document_id')
        const rows = scoped.filter(
          (fact) =>
            fact.state === state && (documentId === null || fact.document_id === documentId),
        )
        page(
          request,
          res,
          rows.map((fact) => factPayload(fact)),
        )
        return
      }
      if (request.method === 'GET' && route === '/documents') {
        const q = request.query.get('q')
        const documents = new Map<
          string,
          {
            id: string
            bank_id: string
            tags: string[]
            document_metadata: Record<string, string>
            memory_unit_count: number
            updated_at: string
          }
        >()
        for (const fact of scoped) {
          if (fact.fact_type === 'observation') continue
          if (q !== null && fact.document_id !== q) continue
          const document = documents.get(fact.document_id) ?? {
            id: fact.document_id,
            bank_id: bankId,
            tags: fact.tags,
            document_metadata: fact.metadata,
            memory_unit_count: 0,
            updated_at: fact.updated_at,
          }
          if (fact.state === 'valid') document.memory_unit_count += 1
          if (Date.parse(fact.updated_at) > Date.parse(document.updated_at)) {
            document.updated_at = fact.updated_at
          }
          documents.set(fact.document_id, document)
        }
        page(request, res, [...documents.values()], control.documentPageSize)
        return
      }
      if (request.method === 'PATCH' && route.startsWith('/documents/')) {
        const id = decodeURIComponent(route.slice('/documents/'.length))
        const documentTags = field(body, 'tags')
        if (!Array.isArray(documentTags) || !documentTags.every((tag) => typeof tag === 'string')) {
          reply(res, { error: 'invalid document tags' }, 400)
          return
        }
        const facts = [...bank.facts.values()].filter(
          (fact) => fact.fact_type !== 'observation' && fact.document_id === id,
        )
        if (facts.length === 0) {
          reply(res, {}, 404)
          return
        }
        for (const fact of facts) {
          fact.tags = documentTags
          fact.updated_at = nextTimestamp()
        }
        reply(res, { success: true })
        return
      }
      if (request.method === 'GET' && route.startsWith('/operations/')) {
        const operationId = decodeURIComponent(route.slice('/operations/'.length))
        reply(res, {
          operation_id: operationId,
          operation_type: 'retain',
          status: bank.operations.has(operationId) ? 'completed' : 'not_found',
        })
        return
      }
      if (request.method === 'PATCH' && route.startsWith('/memories/')) {
        const fact = bank.facts.get(decodeURIComponent(route.slice('/memories/'.length)))
        if (fact === undefined) {
          reply(res, {}, 404)
          return
        }
        const text = field(body, 'text')
        if (typeof text === 'string') {
          fact.text = text
          fact.edited_at = nextTimestamp()
          fact.updated_at = fact.edited_at
        } else if (field(body, 'state') === 'invalidated') {
          fact.state = 'invalidated'
          fact.invalidated_at = nextTimestamp()
        } else {
          reply(res, { error: 'invalid curation' }, 400)
          return
        }
        reply(res, factPayload(fact))
        return
      }
      if (request.method === 'DELETE' && route.startsWith('/documents/')) {
        const documentId = decodeURIComponent(route.slice('/documents/'.length))
        let removed = 0
        for (const [id, fact] of bank.facts) {
          if (fact.document_id === documentId && bank.facts.delete(id)) removed += 1
        }
        deleted.push(documentId)
        reply(res, { success: true, document_id: documentId, memory_units_deleted: removed })
        return
      }
      if (request.method === 'GET' && route === '/directives') {
        page(request, res, [])
        return
      }
      reply(res, {}, 404)
    })
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('fixture listener is unavailable')
  }
  const services: MemoryService[] = []
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    banks,
    retained,
    deleted,
    control,
    open(directory, config) {
      const service = createMemoryService(directory, memoryOptions(config))
      services.push(service)
      return service
    },
    close: async () => {
      for (const service of services.splice(0)) service.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
