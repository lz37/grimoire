import { randomUUID } from 'node:crypto'

import { assert, expect, it } from 'vitest'

import {
  BANKS,
  LEGACY_BANK,
  REFRESHED,
  REVISION,
  context,
  directory,
  fixture,
  receipt,
} from './bank-fixture.js'

import type { TestFact } from './bank-fixture.js'

const recall = { action: 'recall' } as const
const domain = { namespace: 'synthetic-team', sourceKey: 'synthetic-proof-key' }

it('shares explicit Global, Node and Project tags across clients without sharing ownership', async () => {
  const remote = await fixture()
  const first = remote.open(directory(), { ...domain, writer: 'first' })
  const other = remote.open(directory(), { ...domain, writer: 'second', bankMode: 'shared' })
  const scopes = ['global', 'node:machine', 'project:orchard', 'project:meadow']
  const writes = await Promise.all(
    scopes.map((space) =>
      first.execute(context({ space, nodeId: 'machine', binding: `first/${space}` }), {
        action: 'retain',
        text: `fact for ${space}`,
      }),
    ),
  )
  expect(writes.map(({ status }) => status)).toEqual(Array(4).fill('accepted'))
  expect(remote.retained.map(({ bankId }) => bankId)).toEqual(Array(4).fill(LEGACY_BANK))
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const tags = [...bank.facts.values()].map((fact) => {
    expect(fact.tags).toHaveLength(1)
    expect(fact.tags[0]).toMatch(/\S/u)
    return fact.tags[0]
  })
  expect(new Set(tags).size).toBe(scopes.length)

  const mirrors = scopes.map((space) =>
    context({ space, nodeId: 'second-machine', binding: `second/${space}` }),
  )
  const results = await Promise.all(mirrors.map((ctx) => other.execute(ctx, recall)))
  expect(results.map((result) => result.items?.map(({ text }) => text))).toEqual(
    scopes.map((space) => [`fact for ${space}`]),
  )
  const project = mirrors[2]
  const projectFact = results[2].items?.[0]
  assert(projectFact)
  await expect(
    other.execute(project, {
      action: 'memory_edit',
      id: projectFact.id,
      revision: projectFact.revision,
      text: 'not my fact',
    }),
  ).rejects.toMatchObject({ code: 'precondition_failed', data: { reason: 'not_owner' } })
  const wrongKey = remote.open(directory(), {
    ...domain,
    writer: 'other-domain',
    sourceKey: 'wrong-key',
  })
  expect((await wrongKey.execute(project, recall)).items).toEqual([])
  const unmapped = { ...project, canWrite: false, space: 'project:unmapped' }
  expect((await other.execute(unmapped, recall)).items).toEqual([])
  expect(remote.requests.some(({ method }) => method === 'PUT' || method === 'PATCH')).toBe(false)
})

async function mixedScopes(bankMode: 'shared' | 'per-space') {
  const remote = await fixture()
  const path = directory()
  const options = { ...domain, bankMode, writer: 'owner', provisionBanks: true }
  const store = remote.open(path, options)
  const orchard = context({ space: 'project:orchard', nodeId: 'first', binding: 'checkout-a' })
  const meadow = context({ space: 'project:meadow', nodeId: 'second', binding: 'checkout-b' })
  await store.execute(orchard, { action: 'retain', text: 'orchard fact' })
  const meadowSource = receipt(
    await store.execute(meadow, { action: 'retain', text: 'meadow fact' }),
  )
  const [sentA, sentB] = remote.retained
  const bank = remote.banks.get(sentA.bankId)
  const factA =
    bank && [...bank.facts.values()].find(({ document_id }) => document_id === sentA.sourceId)
  const factB = [...(remote.banks.get(sentB.bankId)?.facts.values() ?? [])].find(
    ({ document_id }) => document_id === sentB.sourceId,
  )
  assert(bank && factA && factB)
  const derived: TestFact = {
    id: randomUUID(),
    text: 'orchard and meadow synthesis',
    fact_type: 'observation',
    state: 'valid',
    updated_at: REFRESHED,
    tags: [...factA.tags, ...factB.tags],
    source_memory_ids: [factA.id, factB.id],
  }
  bank.facts.set(derived.id, derived)
  const reader = { ...orchard, canWrite: false }
  return {
    remote,
    path,
    options,
    store,
    orchard,
    meadow,
    meadowSource,
    sentA,
    factA,
    factB,
    derived,
    bank,
    reader,
  }
}

it.each(['shared', 'per-space'] as const)(
  'only admits cross-project synthesis in the %s layout when it stays in one shared Bank',
  async (layout) => {
    const { remote, store, orchard, meadowSource, sentA, factA, factB, derived, bank, reader } =
      await mixedScopes(layout)
    const untagged = { ...derived, id: randomUUID(), tags: [], text: 'untagged knowledge' }
    const wrongProof = { ...factB, id: randomUUID(), tags: factA.tags, text: 'forged orchard fact' }
    const ungrounded = {
      ...derived,
      id: randomUUID(),
      source_memory_ids: [wrongProof.id, factA.id],
      text: 'synthesis of forged proof',
    }
    const foreignOnly = {
      ...derived,
      id: randomUUID(),
      source_memory_ids: [factB.id],
      text: 'synthesis without orchard evidence',
    }
    for (const row of [untagged, wrongProof, ungrounded, foreignOnly]) bank.facts.set(row.id, row)

    const start = remote.requests.length
    const plain = await store.execute(reader, recall)
    const ranked = await store.execute(reader, {
      ...recall,
      query: 'compare the growing conditions',
    })
    const expected = layout === 'shared' ? [factA.id, derived.id].toSorted() : [factA.id]
    expect(plain.items?.map(({ id }) => id).toSorted()).toEqual(expected)
    expect(ranked.items?.map(({ id }) => id).toSorted()).toEqual(expected)
    const base = `${BANKS}/${sentA.bankId}`
    const requests = remote.requests.slice(start)
    const search = requests.filter(({ url }) => url.pathname.endsWith('/memories/recall'))
    expect(search).toHaveLength(1)
    expect(search[0].body).toMatchObject({
      tags: factA.tags,
      tags_match: layout === 'shared' ? 'any_strict' : 'exact',
    })
    for (const { url } of requests) {
      if (!url.pathname.includes('/memories/list') && !url.pathname.endsWith('/documents')) continue
      expect(url.pathname.startsWith(`${base}/`)).toBe(true)
      expect(url.searchParams.getAll('tags')).toEqual(factA.tags)
      expect(url.searchParams.get('document_id')).not.toBe(meadowSource.id)
      if (url.pathname.endsWith('/documents'))
        expect(url.searchParams.get('tags_match')).toBe('exact')
    }

    if (layout === 'shared') {
      const knowledge = ranked.items?.find(({ id }) => id === derived.id)
      assert(knowledge)
      expect(knowledge).toMatchObject({ kind: 'observation', text: derived.text, actions: [] })
      expect(knowledge.sourceId).toBeUndefined()
      expect(knowledge.sourceRevision).toBeUndefined()
      expect(JSON.stringify(knowledge)).not.toContain(factB.id)
      await expect(
        store.execute(orchard, { action: 'forget', id: derived.id, revision: derived.updated_at }),
      ).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'observation_immutable' },
      })
    }
    await expect(
      store.execute(orchard, { action: 'memory_delete', scope: 'source', ...meadowSource }),
    ).rejects.toMatchObject({ code: 'gone' })
    expect(remote.requests.some(({ method }) => method === 'PATCH' || method === 'DELETE')).toBe(
      false,
    )
  },
)

it.each(['correction', 'forget', 'source deletion'] as const)(
  'keeps a known foreign %s from reviving dependent synthesis after reopen',
  async (change) => {
    const { remote, path, options, store, meadow, meadowSource, factA, factB, derived, reader } =
      await mixedScopes('shared')
    const mixed = (await store.execute(reader, recall)).items?.find(({ id }) => id === derived.id)
    assert(mixed)
    expect(store.current(reader.space, mixed)).toBe(true)
    const fact = (await store.execute({ ...meadow, canWrite: false }, recall)).items?.find(
      ({ id }) => id === factB.id,
    )
    assert(fact)
    const { id, revision } = fact
    if (change === 'correction') {
      expect(
        (
          await store.execute(meadow, {
            action: 'memory_edit',
            id,
            revision,
            text: 'corrected meadow',
          })
        ).status,
      ).toBe('edited')
    } else if (change === 'forget') {
      expect((await store.execute(meadow, { action: 'forget', id, revision })).status).toBe(
        'forgotten',
      )
    } else {
      remote.controls.failDelete = true
      await store.execute(meadow, { action: 'memory_delete', scope: 'source', ...meadowSource })
      expect(remote.deleted).toEqual([])
    }
    // The fixture deliberately keeps returning the old observation, as a stale service could.
    expect(store.current(reader.space, mixed)).toBe(false)
    store.close()
    const reopened = remote.open(path, options)
    expect((await reopened.execute(reader, recall)).items?.map((item) => item.id)).toEqual([
      factA.id,
    ])
  },
)

it('rejects a mixed observation older than a known foreign fact revision on admission and current recheck', async () => {
  const { remote, store, meadow, factA, factB, derived, reader } = await mixedScopes('shared')
  derived.updated_at = REVISION
  const readerStore = remote.open(directory(), {
    ...domain,
    bankMode: 'shared',
    writer: 'reader',
  })
  const mixed = (await readerStore.execute(reader, recall)).items?.find(
    ({ id }) => id === derived.id,
  )
  assert(mixed)
  expect(readerStore.current(reader.space, mixed)).toBe(true)

  const before = (await store.execute({ ...meadow, canWrite: false }, recall)).items?.find(
    ({ id }) => id === factB.id,
  )
  assert(before)
  expect(
    (
      await store.execute(meadow, {
        action: 'memory_edit',
        id: factB.id,
        revision: before.revision,
        text: 'corrected meadow',
      })
    ).status,
  ).toBe('edited')

  expect(
    (await readerStore.execute({ ...reader, space: meadow.space }, recall)).items?.map(
      ({ id }) => id,
    ),
  ).toEqual([factB.id])
  expect(readerStore.current(reader.space, mixed)).toBe(false)
  expect((await readerStore.execute(reader, recall)).items?.map(({ id }) => id)).toEqual([factA.id])
})

it('keeps deletion evidence for a support-only fact recorded through an observation', async () => {
  const {
    remote,
    path,
    options,
    store,
    meadow,
    meadowSource,
    factA,
    factB,
    derived,
    bank,
    reader,
  } = await mixedScopes('shared')
  // Rank the mixed observation first so limit: 1 returns only the observation
  // while its verified supporting fact stays out of standalone remote_items.
  bank.facts.delete(factB.id)
  bank.facts.set(factB.id, factB)
  const mixed = (await store.execute(reader, recall)).items?.find(({ id }) => id === derived.id)
  assert(mixed)
  expect(store.current(reader.space, mixed)).toBe(true)
  const onlyObservation = await store.execute(
    { ...meadow, canWrite: false },
    { ...recall, limit: 1 },
  )
  expect(onlyObservation.items?.map(({ id, kind }) => [id, kind])).toEqual([
    [derived.id, 'observation'],
  ])

  remote.controls.failDelete = true
  await store.execute(meadow, { action: 'memory_delete', scope: 'source', ...meadowSource })
  expect(remote.deleted).toEqual([])
  expect(store.current(reader.space, mixed)).toBe(false)
  store.close()
  const reopened = remote.open(path, options)
  expect((await reopened.execute(reader, recall)).items?.map((item) => item.id)).toEqual([factA.id])
})
