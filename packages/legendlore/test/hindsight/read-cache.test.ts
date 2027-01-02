import { assert, expect, it, vi } from 'vitest'

import { memorySpace } from '#legendlore/common/spaces'
import { MemoryError, createMemoryService } from '#legendlore/index'

import { LEGACY_BANK, REFRESHED, REVISION, context, directory, fixture } from './bank-fixture.js'
import { reply } from './http-fixture.js'

import type { ServerResponse } from 'node:http'

import type { OpenConfig } from './bank-fixture.js'

const recent = { action: 'recall', limit: 2 } as const
const ranked = { ...recent, query: 'orchard' }
const reader = context({ canWrite: false })

async function corpus(options?: OpenConfig) {
  const remote = await fixture()
  const path = directory()
  const store = remote.open(path, options)
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const fact = {
    id: 'apple',
    text: 'The orchard produces apples.',
    fact_type: 'world' as const,
    document_id: 'historical',
    tags: [reader.space, 'global'],
    updated_at: REVISION,
    state: 'valid' as const,
  }
  bank.facts.set(fact.id, fact)
  const calls = () => remote.requests.filter(({ url }) => url.pathname.endsWith('/memories/recall'))
  return { remote, path, store, bank, fact, calls }
}

it('reuses raw ranking for 30 seconds, not a caller result or a sliding window', async () => {
  const { remote, store, bank, fact, calls } = await corpus()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const first = await store.execute(reader, ranked)
    const hit = first.items?.[0]
    assert(hit)
    expect(hit).toEqual({ id: fact.id, kind: 'fact', text: fact.text, actions: [] })
    hit.actions.push('forget')
    hit.text = 'not remote text'
    const requests = remote.requests.length
    bank.facts.set(fact.id, { ...fact, text: 'New description.' })
    clock.mockReturnValue(now + 29_999)
    const warm = await store.execute(reader, ranked)
    expect(warm.items).toMatchObject([{ text: fact.text, actions: [] }])
    expect(remote.requests).toHaveLength(requests)
    clock.mockReturnValue(now + 30_000)
    expect((await store.execute(reader, ranked)).items).toMatchObject([
      { text: 'New description.' },
    ])
    expect(calls()).toHaveLength(2)
  } finally {
    clock.mockRestore()
  }
})

it('partitions by selection, coverage, binding, mode and query, not tag order', async () => {
  const { remote, store, calls } = await corpus()
  const multi = { ...reader, space: memorySpace([reader.space, 'global']) }
  await store.execute(multi, ranked)
  await store.execute({ ...multi, space: memorySpace(['global', reader.space]) }, ranked)
  expect(calls()).toHaveLength(1)
  await store.execute(multi, { ...ranked, match: 'all' })
  await store.execute(reader, ranked)
  await store.execute(reader, { ...ranked, limit: 20 })
  await store.execute({ ...reader, binding: 'another-checkout' }, ranked)
  await store.execute(reader, { ...ranked, query: 'apples' })
  await store.execute(reader, { ...ranked, automatic: true })
  await store.execute(reader, { ...ranked, automatic: true, refresh: true })
  expect(calls()).toHaveLength(8)
  await store.execute(reader, recent)
  await store.execute(reader, recent)
  expect(remote.requests.filter(({ url }) => url.pathname.endsWith('/memories/list'))).toHaveLength(
    1,
  )
  const denied = {
    ...reader,
    async verify() {
      throw new MemoryError('target_denied', 'revoked')
    },
  }
  await expect(store.execute(denied, ranked)).rejects.toMatchObject({ code: 'target_denied' })
  expect(calls()).toHaveLength(8)
})

it('refills a cached recent prefix after a different selection disproves its first hit', async () => {
  const { store, bank, fact } = await corpus()
  bank.facts.clear()
  bank.facts.set('summary', {
    id: 'summary',
    fact_type: 'observation',
    text: 'Old watering routine.',
    tags: [reader.space],
    updated_at: REVISION,
    source_memory_ids: ['support'],
    state: 'valid',
  })
  bank.facts.set(fact.id, fact)
  bank.facts.set('support', { ...fact, id: 'support', tags: ['node:farm'], updated_at: REFRESHED })
  const first = { ...recent, limit: 1 }
  expect((await store.execute(reader, first)).items).toMatchObject([{ id: 'summary' }])
  await store.execute({ ...reader, space: 'node:farm' }, first)
  expect((await store.execute(reader, first)).items).toMatchObject([{ id: fact.id }])
})

it('retries failures and bypasses only sequential reuse with a zero TTL', async () => {
  const { remote, store, path, calls } = await corpus()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/memories/recall')) return false
    reply(res, {}, 503)
    return true
  }
  await expect(store.execute(reader, ranked)).rejects.toMatchObject({ code: 'upstream_error' })
  remote.controls.before = undefined
  expect((await store.execute(reader, ranked)).items).toMatchObject([{ id: 'apple' }])
  const cold = remote.open(path, { recallCacheMs: 0 })
  await Promise.all([cold.execute(reader, ranked), cold.execute(reader, ranked)])
  await cold.execute(reader, ranked)
  expect(calls()).toHaveLength(4)
})

it('detaches cancelled and revoked readers independently from ten simultaneous queries', async () => {
  const { remote, store, fact, calls } = await corpus()
  const arrived = Promise.withResolvers<ServerResponse>()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/memories/recall')) return false
    arrived.resolve(res)
    return true
  }
  let granted = true
  const controllers = Array.from({ length: 10 }, () => new AbortController())
  const readers = controllers.map(({ signal }, index) =>
    store.execute(
      {
        ...reader,
        signal,
        check() {
          signal.throwIfAborted()
          if (index === 2 && !granted) throw new MemoryError('target_denied', 'new binding')
        },
      },
      ranked,
    ),
  )
  const results = Promise.allSettled(readers)
  const res = await arrived.promise
  controllers[0].abort()
  controllers[1].abort(new DOMException('expired', 'TimeoutError'))
  granted = false
  await Promise.allSettled(readers.slice(0, 2))
  reply(res, { results: [{ ...fact, type: fact.fact_type }] })
  const settled = await results
  expect(settled.slice(0, 3).map(({ status }) => status)).toEqual([
    'rejected',
    'rejected',
    'rejected',
  ])
  expect(settled[2]).toMatchObject({ reason: { code: 'target_denied' } })
  for (const result of settled.slice(3))
    expect(result).toMatchObject({ status: 'fulfilled', value: { items: [{ id: fact.id }] } })
  expect(calls()).toHaveLength(1)
})

it('aborts abandoned network work and does not publish the cancelled read', async () => {
  const { remote, store, calls } = await corpus()
  const arrived = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/memories/recall')) return false
    res.on('close', closed.resolve)
    arrived.resolve()
    return true
  }
  const one = new AbortController()
  const two = new AbortController()
  const waiting = Promise.allSettled(
    [one, two].map(({ signal }) => store.execute({ ...reader, signal }, ranked)),
  )
  await arrived.promise
  one.abort()
  two.abort()
  expect((await waiting).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
  await closed.promise
  remote.controls.before = undefined
  expect((await store.execute(reader, ranked)).items).toMatchObject([{ id: 'apple' }])
  expect(calls()).toHaveLength(2)
})

it('does not repopulate another selection after a concurrent durable write', async () => {
  const { remote, store, path, fact, calls } = await corpus()
  const arrived = Promise.withResolvers<ServerResponse>()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/memories/recall')) return false
    arrived.resolve(res)
    return true
  }
  const pending = store.execute(reader, ranked)
  const res = await arrived.promise
  const peer = remote.open(path)
  const before = store.snapshotKey
  const written = await peer.execute(context({ space: memorySpace(['global', reader.space]) }), {
    action: 'retain',
    text: 'Pears grow here too.',
  })
  expect(written.status).toBe('accepted')
  // An addition must invalidate queries, not revoke already-delivered memory.
  expect(store.snapshotKey).toBe(before)
  remote.controls.before = undefined
  reply(res, { results: [{ ...fact, type: fact.fact_type }] })
  await pending
  const updated = await store.execute(reader, ranked)
  expect(updated.items?.map(({ text }) => text)).toContain('Pears grow here too.')
  expect(calls()).toHaveLength(2)
})

it('drops a read made during submission when the response is lost after dispatch', async () => {
  const { store, remote, calls } = await corpus()
  const arrived = Promise.withResolvers<ServerResponse>()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/memories')) return false
    arrived.resolve(res)
    return true
  }
  const submission = store.execute(context(), { action: 'retain', text: 'New orchard fact.' })
  const res = await arrived.promise
  await store.execute(reader, ranked)
  res.destroy()
  expect((await submission).status).toBe('pending_verify')
  await store.execute(reader, ranked)
  expect(calls()).toHaveLength(2)
})

it('keeps automatic budgets out of manual recall and refreshes on demand', async () => {
  const { store, calls } = await corpus({
    autoRecall: { budget: 'low', maxTokens: 2048, rerank: { prune: true, dedup: false } },
  })
  const manual = await store.execute(reader, ranked)
  const automatic = await store.execute(reader, { ...ranked, automatic: true })
  expect(automatic.items).toEqual(manual.items)
  const [normal, auto] = calls()
  expect(normal.body).not.toHaveProperty('budget')
  expect(normal.body).not.toHaveProperty('max_tokens')
  expect(normal.body).not.toHaveProperty('rerank')
  expect(auto.body).toMatchObject({
    budget: 'low',
    max_tokens: 2048,
    rerank: { prune: true, dedup: false },
  })
})

it.each([
  { recallCacheMs: -1 },
  { mentalModelsCacheMs: 0.1 },
  { autoRecall: { budget: 'other' } },
  { autoRecall: { maxTokens: 0 } },
  { autoRecall: { rerank: { prune: 1 } } },
])('rejects malformed provider settings %j', (settings) => {
  expect(() =>
    createMemoryService(directory(), {
      provider: 'hindsight',
      options: { url: 'http://127.0.0.1', bank: LEGACY_BANK, ...settings },
    }),
  ).toThrow(MemoryError)
})
