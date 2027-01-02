import { randomUUID } from 'node:crypto'

import { assert, expect, it, vi } from 'vitest'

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
import { reply } from './http-fixture.js'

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
  assert(projectFact.revision)
  expect(projectFact.actions).toEqual([])
  await expect(
    other.execute(project, {
      action: 'memory_edit',
      id: projectFact.id,
      revision: projectFact.revision,
      text: 'not my fact',
    }),
  ).rejects.toMatchObject({ code: 'gone', data: { reason: 'not_found' } })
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
  expect(results[2].items?.map(({ text }) => text)).toEqual([
    'shared note',
    'global only',
    'project only',
    'shared sibling',
  ])
  expect(results[3].items?.map(({ text }) => text)).toEqual(['shared note', 'shared sibling'])
  expect(memorySpace([app, 'global'])).toBe(chosen)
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

it('displays observations from ranked and recent recall without reading unselected support', async () => {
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
  const plainRequests = remote.requests.slice(start)
  const ranked = await store.execute(reader, {
    ...recall,
    query: 'compare the growing conditions',
  })
  const rankedRequests = remote.requests.slice(start + plainRequests.length)
  const expected = [factA.id, derived.id, ungrounded.id, foreignOnly.id].toSorted()
  expect(plain.items?.map(({ id }) => id).toSorted()).toEqual(expected)
  expect(ranked.items?.map(({ id }) => id).toSorted()).toEqual(expected)
  const base = `${BANKS}/${sentA.bankId}`
  const search = rankedRequests.find(({ url }) => url.pathname.endsWith('/memories/recall'))
  expect(search?.body).toMatchObject({ tags: [orchard.space], tags_match: 'any_strict' })
  expect(
    rankedRequests.some(
      ({ url }) => url.pathname.includes('/memories/list') || url.pathname.includes('/documents'),
    ),
  ).toBe(false)
  for (const { url } of plainRequests) {
    if (!url.pathname.includes('/memories/list') && !url.pathname.endsWith('/documents')) continue
    expect(url.pathname.startsWith(`${base}/`)).toBe(true)
    expect(url.searchParams.getAll('tags')).toEqual([orchard.space])
    expect(url.searchParams.get('document_id')).not.toBe(meadowSource.id)
    expect(url.searchParams.get('q')).not.toBe(meadowSource.id)
  }
  expect(plainRequests.some(({ url }) => url.pathname.includes('/documents'))).toBe(false)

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
    const fact = (await store.execute(meadow, recall)).items?.find(({ id }) => id === factB.id)
    assert(fact)
    expect(fact.actions).toContain('memory_edit')
    assert(fact.revision)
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

it('suppresses a recent observation when a read-only client observes a newer support revision', async () => {
  const { remote, store, meadow, factA, factB, derived, reader } = await mixedScopes()
  derived.updated_at = REVISION
  const readerStore = remote.open(directory(), { ...domain, writer: 'reader' })
  const mixed = (await readerStore.execute(reader, recall)).items?.find(
    ({ id }) => id === derived.id,
  )
  assert(mixed)
  expect(readerStore.current(reader.space, mixed)).toBe(true)

  const before = (await store.execute(meadow, recall)).items?.find(({ id }) => id === factB.id)
  assert(before)
  expect(before.actions).toContain('memory_edit')
  assert(before.revision)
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

  const meadowItems = await readerStore.execute({ ...reader, space: meadow.space }, recall)
  const observedFact = meadowItems.items?.find(({ id }) => id === factB.id)
  assert(observedFact)
  expect(observedFact.revision).toBe(REFRESHED)
  expect(observedFact.actions).toEqual([])
  expect(readerStore.current(reader.space, mixed)).toBe(false)
  expect((await readerStore.execute(reader, recall)).items?.map(({ id }) => id)).toEqual([factA.id])
  expect(remote.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1)
  const ranked = await readerStore.execute(reader, {
    ...recall,
    query: 'compare the growing conditions',
  })
  expect(ranked.items?.some(({ id }) => id === derived.id)).toBe(true)
})

it('suppresses a cached observation when another client corrects a fact seen through a different tag', async () => {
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
  assert(before.revision)
  await store.execute(full, {
    action: 'memory_edit',
    id: fact.id,
    revision: before.revision,
    text: 'new evidence',
  })
  const updated = await other.execute({ ...reader, space: meadow.space }, recall)
  expect(updated.items?.some((hit) => hit.text === 'new evidence')).toBe(true)
  expect(other.current(reader.space, item)).toBe(false)
  expect((await other.execute(reader, recall)).items?.some((row) => row.id === id)).toBe(false)
})

it('keeps deletion evidence for a previously observed support fact behind an observation', async () => {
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
  // Finish the pending retain before measuring reads: its own receipt checks the document.
  const settled = await store.execute(meadow, { ...recall, receipt: meadowSource.id })
  expect(settled.status).toBe('ready')
  const start = remote.requests.length
  // Rank the mixed observation first so limit: 1 returns only the observation
  // even though its supporting fact stays out of the returned items.
  bank.facts.delete(factB.id)
  bank.facts.set(factB.id, factB)
  const mixed = (await store.execute(reader, recall)).items?.find(({ id }) => id === derived.id)
  assert(mixed)
  expect(store.current(reader.space, mixed)).toBe(true)
  const support = (await store.execute(meadow, recall)).items?.find(({ id }) => id === factB.id)
  assert(support)
  expect(support.actions).toContain('memory_edit')
  const onlyObservation = await store.execute(meadow, { ...recall, limit: 1 })
  expect(onlyObservation.items?.map(({ id, kind }) => [id, kind])).toEqual([
    [derived.id, 'observation'],
  ])
  expect(remote.requests.slice(start).some(({ url }) => url.pathname.includes('/documents'))).toBe(
    false,
  )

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

it('resolves managed query actions with one targeted lookup and preserves sibling facts', async () => {
  const remote = await fixture()
  const writer = remote.open(directory(), { ...domain, writer: 'owner' })
  const ctx = context({ space: 'project:orchard', nodeId: 'first', binding: 'checkout-a' })
  const retained = await writer.execute(ctx, { action: 'retain', text: 'managed orchard note' })
  expect(retained.status).toBe('accepted')
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const original = [...bank.facts.values()].find(({ document_id }) => document_id === sent.sourceId)
  assert(original)
  const sibling: TestFact = {
    ...original,
    id: randomUUID(),
    text: 'same document sibling',
    updated_at: REVISION,
  }
  bank.facts.set(sibling.id, sibling)

  const base = `${BANKS}/${sent.bankId}`
  const recallStart = remote.requests.length
  const ranked = await writer.execute(ctx, { ...recall, query: 'orchard note' })
  const queryRequests = remote.requests.slice(recallStart)
  expect(ranked.items?.map(({ text }) => text)).toEqual([
    'managed orchard note',
    'same document sibling',
  ])
  expect(ranked.items?.map(({ actions }) => actions)).toEqual([
    expect.arrayContaining(['memory_edit', 'forget', 'memory_delete']),
    expect.arrayContaining(['memory_edit', 'forget', 'memory_delete']),
  ])
  expect(ranked.items?.map(({ revision }) => revision)).toEqual([REVISION, REVISION])
  expect(queryRequests.some(({ url }) => url.pathname.includes('/documents'))).toBe(false)
  const targeted = queryRequests.filter(({ url }) => url.pathname === `${base}/memories/list`)
  expect(targeted).toHaveLength(1)
  expect(targeted[0]?.url.searchParams.get('document_id')).toBe(sent.sourceId)
  expect(targeted[0]?.url.searchParams.getAll('tags')).toContain(ctx.space)

  const siblingItem = ranked.items?.[1]
  assert(siblingItem)
  assert(siblingItem.revision)
  expect(
    (
      await writer.execute(ctx, {
        action: 'memory_edit',
        id: siblingItem.id,
        revision: siblingItem.revision,
        text: 'corrected sibling',
      })
    ).status,
  ).toBe('edited')
  expect(bank.facts.get(sibling.id)?.text).toBe('corrected sibling')
  expect(bank.facts.get(original.id)?.text).toBe('managed orchard note')

  const peer = remote.open(directory(), { ...domain, writer: 'owner' })
  const peerRecall = await peer.execute(ctx, recall)
  const originalItem = peerRecall.items?.find(({ id }) => id === original.id)
  assert(originalItem)
  assert(originalItem.revision)
  expect(
    (
      await peer.execute(ctx, {
        action: 'memory_edit',
        id: original.id,
        revision: originalItem.revision,
        text: 'peer update',
      })
    ).status,
  ).toBe('edited')
  const rankedOriginal = ranked.items?.[0]
  assert(rankedOriginal)
  assert(rankedOriginal.revision)
  await expect(
    writer.execute(ctx, {
      action: 'memory_edit',
      id: original.id,
      revision: rankedOriginal.revision,
      text: 'stale overwrite',
    }),
  ).rejects.toMatchObject({ code: 'precondition_failed', data: { reason: 'conflict' } })
  expect(remote.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(2)
  expect(bank.facts.get(original.id)?.text).toBe('peer update')
})

it('keeps a managed ranked hit displayable when targeted management lookup is incomplete', async () => {
  const remote = await fixture()
  const writer = remote.open(directory(), { ...domain, writer: 'owner' })
  const ctx = context({ space: 'project:orchard', nodeId: 'first', binding: 'checkout-a' })
  await writer.execute(ctx, { action: 'retain', text: 'managed orchard note' })
  remote.controls.before = (req, res) => {
    if (!req.url.pathname.endsWith('/memories/list')) return false
    reply(res, {
      items: [],
      total: 0,
      offset: 0,
      limit: Number(req.url.searchParams.get('limit')),
    })
    return true
  }
  const result = await writer.execute(ctx, { ...recall, query: 'managed orchard note' })
  expect(result.items).toHaveLength(1)
  const item = result.items?.[0]
  assert(item)
  expect(item).toMatchObject({
    kind: 'fact',
    text: 'managed orchard note',
    actions: [],
  })
  expect('revision' in item).toBe(false)
  expect(result.note).toContain('read-only')
  expect(remote.requests.some(({ url }) => url.pathname.includes('/documents'))).toBe(false)
})

it('rereads another client change after the recall cache expires or when caching is disabled', async () => {
  const remote = await fixture()
  const writer = remote.open(directory(), { ...domain, writer: 'owner', recallCacheMs: 0 })
  const cachedReader = remote.open(directory(), {
    ...domain,
    writer: 'reader',
    recallCacheMs: 60_000,
  })
  const freshReader = remote.open(directory(), {
    ...domain,
    writer: 'reader',
    recallCacheMs: 0,
  })
  const space = 'project:orchard'
  const owner = context({ space, nodeId: 'first', binding: 'checkout-a' })
  const reader = context({
    space,
    nodeId: 'second',
    binding: 'checkout-b',
    canWrite: false,
  })
  await writer.execute(owner, { action: 'retain', text: 'original orchard note' })
  const query = { ...recall, query: 'orchard note' } as const

  expect((await cachedReader.execute(reader, query)).items?.map(({ text }) => text)).toEqual([
    'original orchard note',
  ])
  const ownerHits = await writer.execute(owner, query)
  const owned = ownerHits.items?.[0]
  assert(owned)
  assert(owned.revision)
  expect(owned.actions).toContain('memory_edit')
  const edit = await writer.execute(owner, {
    action: 'memory_edit',
    id: owned.id,
    revision: owned.revision,
    text: 'revised orchard note',
  })
  expect(edit.status).toBe('edited')

  expect((await cachedReader.execute(reader, query)).items?.map(({ text }) => text)).toEqual([
    'original orchard note',
  ])
  expect((await freshReader.execute(reader, query)).items?.map(({ text }) => text)).toEqual([
    'revised orchard note',
  ])
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 120_000)
  try {
    expect((await cachedReader.execute(reader, query)).items?.map(({ text }) => text)).toEqual([
      'revised orchard note',
    ])
  } finally {
    clock.mockRestore()
  }
})
