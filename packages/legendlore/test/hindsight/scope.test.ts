import { randomUUID } from 'node:crypto'

import { assert, expect, it } from 'vitest'

import { memorySpace, protocolTag, semanticTags } from '#legendlore/common/spaces'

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
  const other = remote.open(directory(), { ...domain, writer: 'second' })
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
  expect(
    [...bank.facts.values()]
      .map(({ tags }) => tags)
      .toSorted((left, right) => left.join('\0').localeCompare(right.join('\0'))),
  ).toEqual(
    scopes
      .map((tag) => [tag, 'harness:grimoire', protocolTag])
      .toSorted((left, right) => left.join('\0').localeCompare(right.join('\0'))),
  )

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

it('matches a semantic union or intersection without duplicating multi-tag sibling facts', async () => {
  const remote = await fixture()
  const writer = remote.open(directory(), { ...domain, writer: 'owner' })
  const app = 'project:/github.com/fruit/global'
  const chosen = memorySpace([app, 'global'])
  const full = memorySpace(['node:gardener', app, 'global'])
  await writer.execute(context({ space: full }), { action: 'retain', text: 'shared note' })
  await writer.execute(context({ space: 'global' }), { action: 'retain', text: 'global only' })
  await writer.execute(context({ space: app }), { action: 'retain', text: 'project only' })
  const bank = remote.banks.get(LEGACY_BANK)
  const sharedNote = bank?.facts.values().next().value
  assert(bank && sharedNote)
  const sibling = { ...sharedNote, id: randomUUID(), text: 'shared sibling' }
  bank.facts.set(sibling.id, sibling)
  for (const tags of [[], ['harness:grimoire', protocolTag], ['project:meadow', protocolTag]]) {
    const native = {
      ...sharedNote,
      id: randomUUID(),
      document_id: 'synthetic-noise',
      metadata: {},
      text: 'irrelevant native note',
      tags,
    }
    bank.facts.set(native.id, native)
  }

  const ctx = context({ space: chosen })
  const results = await Promise.all(
    [undefined, 'shared terminology'].flatMap((query) =>
      (['any', 'all'] as const).map((match) => writer.execute(ctx, { ...recall, query, match })),
    ),
  )
  const union = ['global only', 'project only', 'shared note', 'shared sibling']
  const intersection = ['shared note', 'shared sibling']
  expect(results.map(({ items }) => items?.map(({ text }) => text).toSorted())).toEqual([
    union,
    intersection,
    union,
    intersection,
  ])
  expect(results[1].items?.map(({ actions }) => actions)).toEqual([[], []])
  const fullView = await writer.execute(context({ space: full }), { ...recall, match: 'all' })
  const original = fullView.items?.find(({ id }) => id === sharedNote.id)
  assert(original)
  expect(original.actions).toContain('memory_edit')
  expect(
    remote.requests
      .filter(({ url }) => url.pathname.endsWith('/memories/recall'))
      .map(({ body }) => body),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ tags: ['global', app], tags_match: 'any_strict' }),
      expect.objectContaining({ tags: ['global', app], tags_match: 'all_strict' }),
    ]),
  )
})

async function mixedScopes() {
  const remote = await fixture()
  const path = directory()
  const options = { ...domain, writer: 'owner' }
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
    tags: semanticTags([...factA.tags, ...factB.tags]),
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

it('uses opaque foreign support without reading an unselected source', async () => {
  const { remote, store, orchard, meadowSource, sentA, factA, factB, derived, bank, reader } =
    await mixedScopes()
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
  const expected = [factA.id, derived.id].toSorted()
  expect(plain.items?.map(({ id }) => id).toSorted()).toEqual(expected)
  expect(ranked.items?.map(({ id }) => id).toSorted()).toEqual(expected)
  const base = `${BANKS}/${sentA.bankId}`
  const requests = remote.requests.slice(start)
  const search = requests.find(({ url }) => url.pathname.endsWith('/memories/recall'))
  expect(search?.body).toMatchObject({ tags: [orchard.space], tags_match: 'any_strict' })
  for (const { url } of requests) {
    if (!url.pathname.includes('/memories/list') && !url.pathname.endsWith('/documents')) continue
    expect(url.pathname.startsWith(`${base}/`)).toBe(true)
    expect(url.searchParams.getAll('tags')).toEqual([orchard.space])
    expect(url.searchParams.get('document_id')).not.toBe(meadowSource.id)
    expect(url.searchParams.get('q')).not.toBe(meadowSource.id)
  }

  const knowledge = ranked.items?.find(({ id }) => id === derived.id)
  assert(knowledge)
  expect(knowledge).toMatchObject({ kind: 'observation', text: derived.text, actions: [] })
  expect(knowledge.sourceId).toBeUndefined()
  expect(knowledge.sourceRevision).toBeUndefined()
  expect(JSON.stringify(knowledge)).not.toContain(factB.id)
  await expect(
    store.execute(orchard, { action: 'forget', id: derived.id, revision: derived.updated_at }),
  ).rejects.toMatchObject({ code: 'gone' })
  await expect(
    store.execute(orchard, { action: 'memory_delete', scope: 'source', ...meadowSource }),
  ).rejects.toMatchObject({ code: 'gone' })
  expect(remote.requests.some(({ method }) => method === 'PATCH' || method === 'DELETE')).toBe(
    false,
  )
})

it.each(['correction', 'forget', 'source deletion'] as const)(
  'keeps a known foreign %s from reviving dependent synthesis after reopen',
  async (change) => {
    const { remote, path, options, store, meadow, meadowSource, factA, factB, derived, reader } =
      await mixedScopes()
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
  const { remote, store, meadow, factA, factB, derived, reader } = await mixedScopes()
  derived.updated_at = REVISION
  const readerStore = remote.open(directory(), {
    ...domain,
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

it('expires resolved proof when another writer corrects a fact seen through a different tag', async () => {
  const { remote, store, orchard, meadow, bank, reader } = await mixedScopes()
  const full = context({ space: memorySpace([orchard.space, meadow.space]) })
  await store.execute(full, { action: 'retain', text: 'shared evidence' })
  const fact = [...bank.facts.values()].find(({ text }) => text === 'shared evidence')
  assert(fact)
  const id = randomUUID()
  bank.facts.set(id, {
    id,
    text: 'first synthesis',
    fact_type: 'observation',
    state: 'valid',
    updated_at: REVISION,
    tags: [orchard.space],
    source_memory_ids: [fact.id],
  })
  const other = remote.open(directory(), { ...domain, writer: 'reader' })
  const item = (await other.execute(reader, recall)).items?.find((row) => row.id === id)
  assert(item)
  expect(other.current(reader.space, item)).toBe(true)
  const before = (await store.execute(full, recall)).items?.find((row) => row.id === fact.id)
  assert(before)
  await store.execute(full, {
    action: 'memory_edit',
    id: fact.id,
    revision: before.revision,
    text: 'new evidence',
  })
  const updated = await other.execute({ ...reader, space: meadow.space }, recall)
  expect(updated.items?.some((hit) => hit.text === 'new evidence')).toBe(true)
  expect(other.current(reader.space, item)).toBe(false)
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
  } = await mixedScopes()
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

  const revisited = await store.execute(reader, recall)
  expect(revisited.items?.some((row) => row.id === derived.id)).toBe(true)
  remote.controls.failDelete = true
  await store.execute(meadow, { action: 'memory_delete', scope: 'source', ...meadowSource })
  expect(remote.deleted).toEqual([])
  expect(store.current(reader.space, mixed)).toBe(false)
  store.close()
  const reopened = remote.open(path, options)
  expect((await reopened.execute(reader, recall)).items?.map((item) => item.id)).toEqual([factA.id])
})
