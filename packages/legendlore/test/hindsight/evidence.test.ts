import { randomUUID } from 'node:crypto'

import { assert, expect, it } from 'vitest'

import { REFRESHED, REVISION, context, directory, fixture, receipt } from './bank-fixture.js'
import { reply } from './http-fixture.js'

import type { TestFact } from './bank-fixture.js'

const SPACE = 'project:orchard'
const DOMAIN = { namespace: 'synthetic-team', sourceKey: 'synthetic-proof-key' } as const
const OBSERVATION = '2026-06-04T10:01:04.123450+00:00'
const recall = { action: 'recall' } as const

async function retained() {
  const remote = await fixture()
  const path = directory()
  const config = { ...DOMAIN, writer: 'owner' }
  const store = remote.open(path, config)
  const owner = context({ space: SPACE, nodeId: 'first', binding: 'owner-checkout' })
  const source = receipt(
    await store.execute(owner, { action: 'retain', text: 'orchard source fact' }),
  )
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  assert(bank)
  const fact = [...bank.facts.values()].find(({ document_id }) => document_id === sent.sourceId)
  assert(fact)
  const reader = { ...owner, binding: 'reader-checkout', canWrite: false }
  return { remote, path, config, store, owner, reader, source, bank, fact }
}

function observation(ids: string[], text: string): TestFact {
  return {
    id: randomUUID(),
    text,
    fact_type: 'observation',
    state: 'valid',
    updated_at: OBSERVATION,
    tags: [SPACE],
    source_memory_ids: ids,
  }
}

function response(row: TestFact) {
  return {
    id: row.id,
    text: row.text,
    type: row.fact_type,
    tags: row.tags,
    document_id: row.document_id,
    metadata: row.metadata,
    mentioned_at: row.mentioned_at,
    source_fact_ids: row.source_memory_ids,
  }
}

it('links pending source deletion to rejected ranked facts and unreturned siblings before the first recall', async () => {
  const { remote, path, config, store, owner, reader, source, bank, fact } = await retained()
  const sibling: TestFact = { ...fact, id: randomUUID(), text: 'orchard sibling fact' }
  const direct = observation([fact.id], 'synthesis of returned fact')
  const siblingDerived = observation([sibling.id], 'synthesis of unreturned sibling')
  for (const row of [sibling, direct, siblingDerived]) bank.facts.set(row.id, row)

  remote.controls.failDelete = true
  await store.execute(owner, { action: 'memory_delete', scope: 'source', ...source })
  expect(remote.deleted).toEqual([])

  remote.controls.before = ({ method, url }, res) => {
    if (method !== 'POST' || !url.pathname.endsWith('/memories/recall')) return false
    reply(res, { results: [response(fact), response(direct), response(siblingDerived)] })
    return true
  }

  const first = await store.execute(owner, { ...recall, query: 'orchard synthesis' })
  expect(first.items).toEqual([])
  expect(remote.deleted).toEqual([])

  store.close()
  const reopened = remote.open(path, config)
  expect((await reopened.execute(reader, recall)).items).toEqual([])
})

it('rejects a previously proven observation whose ranked result omits support IDs after its support is forgotten', async () => {
  const { remote, store, owner, bank, fact } = await retained()
  const derived = observation([fact.id], 'orchard synthesis')
  bank.facts.set(derived.id, derived)

  const proven = await store.execute(owner, recall)
  const support = proven.items?.find(({ id }) => id === fact.id)
  const observed = proven.items?.find(({ id }) => id === derived.id)
  assert(support)
  assert(observed)
  assert(support.revision)
  expect(store.current(owner.space, observed)).toBe(true)
  expect(
    (await store.execute(owner, { action: 'forget', id: fact.id, revision: support.revision }))
      .status,
  ).toBe('forgotten')
  expect(store.current(owner.space, observed)).toBe(false)

  remote.controls.before = ({ method, url }, res) => {
    if (method !== 'POST' || !url.pathname.endsWith('/memories/recall')) return false
    reply(res, {
      results: [
        {
          id: derived.id,
          text: derived.text,
          type: 'observation',
          tags: [...derived.tags],
          mentioned_at: OBSERVATION,
        },
      ],
    })
    return true
  }
  const ranked = await store.execute(owner, { ...recall, query: 'orchard synthesis' })
  expect(ranked.items).toEqual([])
})

it('accepts a read-only refreshed observation backed by the current fact proof', async () => {
  const { store, owner, reader, bank, fact } = await retained()
  const before = (await store.execute(owner, recall)).items?.find(({ id }) => id === fact.id)
  assert(before)
  assert(before.revision)
  expect(
    (
      await store.execute(owner, {
        action: 'memory_edit',
        id: fact.id,
        revision: before.revision,
        text: 'orchard revised fact',
      })
    ).status,
  ).toBe('edited')

  const derived = observation([fact.id], 'refreshed orchard synthesis')
  bank.facts.set(derived.id, derived)
  const root = await store.execute(owner, recall)
  expect(root.items?.some(({ id, revision }) => id === fact.id && revision === REFRESHED)).toBe(
    true,
  )
  expect(root.items?.some(({ id }) => id === derived.id)).toBe(true)

  const readable = (await store.execute(reader, recall)).items?.find(({ id }) => id === derived.id)
  assert(readable)
  expect(readable).toMatchObject({ kind: 'observation', text: derived.text, actions: [] })
  expect(store.current(reader.space, readable)).toBe(true)
})

it('rejects a read-only display after another lookup records a newer fact revision', async () => {
  const { remote, store, owner, reader, fact } = await retained()
  const previous = (await store.execute(reader, recall)).items?.find(({ id }) => id === fact.id)
  assert(previous)
  expect(previous.revision).toBe(REVISION)
  expect(store.current(owner.space, previous)).toBe(true)

  const peer = remote.open(directory(), { ...DOMAIN, writer: 'owner' })
  const peerOwned = (await peer.execute(owner, recall)).items?.find(({ id }) => id === fact.id)
  assert(peerOwned)
  assert(peerOwned.revision)
  expect(
    (
      await peer.execute(owner, {
        action: 'memory_edit',
        id: fact.id,
        revision: peerOwned.revision,
        text: 'peer revised orchard fact',
      })
    ).status,
  ).toBe('edited')

  const latest = (await store.execute(owner, recall)).items?.find(({ id }) => id === fact.id)
  assert(latest)
  expect(latest.revision).toBe(REFRESHED)
  expect(store.current(owner.space, latest)).toBe(true)
  expect(store.current(owner.space, previous)).toBe(false)
})

it('keeps a newer owner handle when a cached older ranking is revisited', async () => {
  const { remote, store, owner, fact } = await retained()
  const queryA = { ...recall, query: 'orchard source' } as const
  const stale = (await store.execute(owner, queryA)).items?.find(({ id }) => id === fact.id)
  assert(stale)
  assert(stale.revision)
  expect(stale.revision).toBe(REVISION)
  expect(stale.actions).toContain('forget')

  const peer = remote.open(directory(), { ...DOMAIN, writer: 'owner' })
  const peerOwned = (await peer.execute(owner, recall)).items?.find(({ id }) => id === fact.id)
  assert(peerOwned)
  assert(peerOwned.revision)
  expect(
    (
      await peer.execute(owner, {
        action: 'memory_edit',
        id: fact.id,
        revision: peerOwned.revision,
        text: 'peer revised orchard fact',
      })
    ).status,
  ).toBe('edited')

  const display = await store.execute({ ...owner, canWrite: false }, recall)
  expect(display.items).toMatchObject([{ revision: REFRESHED, actions: [] }])
  await expect(
    store.execute(owner, { action: 'forget', id: stale.id, revision: stale.revision }),
  ).rejects.toMatchObject({ code: 'precondition_failed', data: { reason: 'stale_version' } })
  const fresh = (await store.execute(owner, { ...recall, query: 'revised orchard' })).items?.find(
    ({ id }) => id === fact.id,
  )
  assert(fresh)
  expect(fresh.revision).toBe(REFRESHED)
  expect(fresh.actions).toContain('forget')
  expect(store.current(owner.space, fresh)).toBe(true)

  const repeated = await store.execute(owner, queryA)
  expect(repeated.items?.find(({ id }) => id === fact.id)?.revision).not.toBe(REVISION)
  await expect(
    store.execute(owner, { action: 'forget', id: stale.id, revision: stale.revision }),
  ).rejects.toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_version' },
  })
  expect(remote.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1)
  expect(store.current(owner.space, fresh)).toBe(true)
})
