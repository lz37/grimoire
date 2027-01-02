import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

import { object } from '../harness/arguments.ts'

export const BANK = 'joint-fixture'
export const OLD = 'quartz inventory J1_OLD_CANARY'
export const CORRECTED = 'quartz inventory J1_NEW_CANARY'
export const UNCERTAIN = 'topaz inventory J1_UNCERTAIN_CANARY'
const prefix = `/v1/default/banks/${BANK}`

interface Fact {
  readonly id: string
  readonly document_id: string
  readonly tags: string[]
  readonly metadata: Record<string, unknown>
  readonly fact_type: 'world'
  readonly state: 'valid'
  text: string
  updated_at: string
  edited_at?: string
}

interface Hit {
  readonly client: string
  readonly method: string | undefined
  readonly route: string
  readonly query: string | undefined
  readonly tags: string[]
  readonly match: string | undefined
}

/** The external protocol only: new facts and operation IDs come from real retain requests. */
export async function startMemoryPeer(log: string) {
  const hits: Hit[] = []
  const attempts: { operation: string; fact: Fact; client: string }[] = []
  const ready = new Set<string>()
  const unavailable = new Set<string>()
  const failures: unknown[] = []
  let bankExists = false
  const server = createServer(async (req, res) => {
    const reply = (data: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    try {
      const client = req.headers.authorization?.replace(/^Bearer /u, '') ?? ''
      assert(['a', 'b', 'c'].includes(client), 'unexpected memory client')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = url.pathname === '/version' ? '/version' : url.pathname.slice(prefix.length)
      assert(
        url.pathname === '/version' ||
          url.pathname === prefix ||
          url.pathname.startsWith(`${prefix}/`),
        'all memory requests must use the configured Bank',
      )
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        assert(Buffer.isBuffer(chunk))
        chunks.push(chunk)
      }
      const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      assert(object(body))
      const tags = url.searchParams.getAll('tags')
      if (Array.isArray(body.tags)) {
        for (const tag of body.tags) {
          assert.equal(typeof tag, 'string')
          tags.push(tag)
        }
      }
      const query = typeof body.query === 'string' ? body.query : undefined
      const method = req.method
      const tagsMatch = body.tags_match ?? url.searchParams.get('tags_match')
      const match = typeof tagsMatch === 'string' ? tagsMatch : undefined
      const hit = { client, route, method, query, tags, match }
      hits.push(hit)
      appendFileSync(log, `${JSON.stringify(hit)}\n`)
      if (method === 'GET' && route === '/version') {
        if (unavailable.has(client)) res.writeHead(503).end()
        else reply({ api_version: '1.3.0', features: { observations: false } })
      } else if (method === 'GET' && route === '/config') {
        if (bankExists)
          reply({ bank_id: BANK, config: { store_document_text: false }, overrides: {} })
        else res.writeHead(404).end('{}')
      } else if (method === 'PUT' && route === '') {
        assert(!bankExists, 'an existing shared Bank must not be overwritten')
        assert.deepEqual(body, {})
        bankExists = true
        reply({ bank_id: BANK, name: BANK })
      } else if (!bankExists) {
        throw new Error('Memory operation preceded Bank setup')
      } else if (method === 'POST' && route === '/memories') {
        const operation = body.operation_id
        assert(typeof operation === 'string' && body.async === true)
        assert(Array.isArray(body.items) && body.items.length === 1)
        const item: unknown = body.items[0]
        assert(object(item))
        const { document_id, content, metadata, tags: itemTags } = item
        assert(typeof document_id === 'string' && typeof content === 'string' && object(metadata))
        assert(Array.isArray(itemTags) && itemTags.every((tag: unknown) => typeof tag === 'string'))
        const semantic = itemTags.filter(
          (tag) => tag === 'global' || tag.startsWith('node:') || tag.startsWith('project:'),
        )
        assert(semantic.length > 0, 'retained source requires a semantic tag')
        assert.deepEqual(
          itemTags.toSorted(),
          [...new Set([...semantic, 'harness:grimoire', 'protocol:legendlore:v1'])].toSorted(),
        )
        assert.deepEqual(
          item.observation_scopes,
          semantic.map((tag) => [tag]),
        )
        assert.equal(metadata.grimoire_legend_writer, client)
        const fact: Fact = {
          id: randomUUID(),
          document_id,
          tags: itemTags,
          metadata,
          text: content,
          fact_type: 'world',
          state: 'valid',
          updated_at: '2026-12-20T00:00:00Z',
        }
        attempts.push({ operation, fact, client })
        appendFileSync(
          log,
          `${JSON.stringify({ client, operation, document_id, tags: itemTags })}\n`,
        )
        if (content === UNCERTAIN) res.destroy()
        else
          reply({
            operation_id: operation,
            success: true,
            bank_id: BANK,
            items_count: 1,
            async: true,
          })
      } else if (method === 'GET' && route.startsWith('/operations/')) {
        const operation = route.slice('/operations/'.length)
        const submission = attempts.find((attempt) => attempt.operation === operation)
        assert.equal(submission?.client, client, 'unexpected status lookup or cross-writer lookup')
        reply({
          operation_id: operation,
          operation_type: 'retain',
          status: ready.has(operation) ? 'completed' : 'processing',
        })
      } else if (method === 'PATCH' && route.startsWith('/memories/')) {
        const id = route.slice('/memories/'.length)
        const fact = attempts.find((attempt) => attempt.fact.id === id)?.fact
        assert(fact && typeof body.text === 'string')
        assert.equal(fact.metadata.grimoire_legend_writer, client)
        fact.text = body.text
        fact.updated_at = fact.edited_at = '2026-12-20T00:00:01Z'
        reply({ ...fact, type: fact.fact_type })
      } else if (
        (method === 'POST' && route === '/memories/recall') ||
        (method === 'GET' && ['/memories/list', '/documents'].includes(route))
      ) {
        assert(
          tags.length > 0 && tags.every((tag) => tag.trim() !== '' && !tag.includes('*')),
          'explicit nonempty tags are required',
        )
        assert(match === 'any_strict' || match === 'all_strict', 'unsupported tag scope')
        if (route === '/memories/recall') {
          assert(
            tags.every(
              (tag) => tag === 'global' || tag.startsWith('node:') || tag.startsWith('project:'),
            ),
            'recall must not filter by protocol or harness tags',
          )
        }
        const doc = url.searchParams.get('document_id') ?? url.searchParams.get('q')
        const facts = attempts.flatMap(({ operation, fact }) => {
          const scoped =
            match === 'all_strict'
              ? tags.every((tag) => fact.tags.includes(tag))
              : tags.some((tag) => fact.tags.includes(tag))
          return ready.has(operation) && scoped && (doc === null || fact.document_id === doc)
            ? [fact]
            : []
        })
        if (route === '/memories/recall') {
          assert(typeof query === 'string')
          const lower = query.toLowerCase()
          const results = []
          for (const fact of facts) {
            if (lower.includes(fact.text.split(' ')[0]))
              results.push({ ...fact, type: fact.fact_type })
          }
          reply({ results })
        } else {
          const items =
            route === '/documents'
              ? facts.map((fact) => ({
                  id: fact.document_id,
                  bank_id: BANK,
                  tags: fact.tags,
                  document_metadata: fact.metadata,
                  memory_unit_count: 1,
                }))
              : facts.filter(({ state }) => state === url.searchParams.get('state'))
          const offset = Number(url.searchParams.get('offset'))
          const limit = Number(url.searchParams.get('limit'))
          reply({ items: items.slice(offset, offset + limit), total: items.length, limit, offset })
        }
      } else {
        throw new Error(`Unexpected memory endpoint: ${method} ${route}`)
      }
    } catch (error) {
      failures.push(error)
      res.writeHead(500).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
    attempts,
    failures,
    unavailable,
    complete(receipt: string) {
      const attempt = attempts.find(({ fact }) => fact.document_id === receipt)
      assert(attempt, 'receipt never reached the remote service')
      ready.add(attempt.operation)
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
