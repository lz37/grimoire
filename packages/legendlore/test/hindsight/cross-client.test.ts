import { randomUUID } from 'node:crypto'

import { assert, expect, it } from 'vitest'

import {
  originMarker,
  parseSourceDomain,
  sourceMetadata,
  sourceTag,
  verifySourceMetadata,
} from '#legendlore/common/source-domain'
import { HindsightClient } from '#legendlore/providers/hindsight/client'

import { BANKS, LEGACY_BANK, REFRESHED, context, directory, fixture } from './bank-fixture.js'
import { reply } from './http-fixture.js'

import type { MemoryService } from '#legendlore/index'

import type { HindsightFixture, TestFact } from './bank-fixture.js'

const NAMESPACE = 'atlas-team'
const SOURCE_KEY = 'isolated-source-domain-key'
const SPACE = 'project:atlas'
const recall = { action: 'recall' } as const
const rejected = { code: 'upstream_error', data: { reason: 'rejected' } }

function domainFor(writer = 'writer-a', sourceKey = SOURCE_KEY, provisionBanks = false) {
  const domain = parseSourceDomain({ namespace: NAMESPACE, writer, sourceKey, provisionBanks })
  assert(domain)
  return domain
}

function shared(
  remote: HindsightFixture,
  writer: string,
  bankMode: 'per-space' | 'shared',
  options: {
    provisionBanks?: boolean
    apiKey?: string
    namespace?: string
    sourceKey?: string
  } = {},
): MemoryService {
  return remote.open(directory(), {
    bankMode,
    namespace: options.namespace ?? NAMESPACE,
    writer,
    sourceKey: options.sourceKey ?? SOURCE_KEY,
    provisionBanks: options.provisionBanks,
    apiKey: options.apiKey,
  })
}

it.each(['per-space', 'shared'] as const)(
  'reads and writes across three fresh roots with independent directories (%s Bank)',
  async (bankMode) => {
    const remote = await fixture()
    const a = shared(remote, 'writer-a', bankMode, {
      provisionBanks: bankMode === 'per-space',
    })
    const b = shared(remote, 'writer-b', bankMode)
    const c = shared(remote, 'writer-c', bankMode)
    const ctxA = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
    const ctxB = context({ space: SPACE, binding: 'b-binding', nodeId: 'node-b' })
    const ctxC = context({ space: SPACE, binding: 'c-binding', nodeId: 'node-c' })
    const readerC = { ...ctxC, canWrite: false }

    expect((await c.execute(readerC, recall)).items).toEqual([])
    if (bankMode === 'per-space') {
      expect(remote.requests.filter(({ method }) => method === 'PUT')).toEqual([])
    }

    expect((await a.execute(ctxA, { action: 'retain', text: 'alpha fact' })).status).toBe(
      'accepted',
    )
    const seenByC = await c.execute(readerC, recall)
    expect(seenByC.items?.map(({ text }) => text)).toEqual(['alpha fact'])
    const seenItem = seenByC.items?.[0]
    assert(seenItem)
    expect(seenItem.differentEnvironment).toBe(true)
    expect(typeof seenItem.sourceId).toBe('string')
    expect(typeof seenItem.sourceRevision).toBe('string')

    expect((await b.execute(ctxB, { action: 'retain', text: 'beta fact' })).status).toBe('accepted')
    expect((await a.execute(ctxA, recall)).items?.map(({ text }) => text).toSorted()).toEqual([
      'alpha fact',
      'beta fact',
    ])
    const allByC = await c.execute(readerC, recall)
    expect(allByC.items?.map(({ text }) => text).toSorted()).toEqual(['alpha fact', 'beta fact'])
    const betaByC = allByC.items?.find(({ text }) => text === 'beta fact')
    expect(betaByC?.differentEnvironment).toBe(true)

    const byA = await a.execute(ctxA, recall)
    const alphaForA = byA.items?.find(({ text }) => text === 'alpha fact')
    const betaForA = byA.items?.find(({ text }) => text === 'beta fact')
    expect(alphaForA?.differentEnvironment).toBeUndefined()
    expect(betaForA?.differentEnvironment).toBe(true)

    if (bankMode === 'per-space') {
      expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
      expect(new Set(remote.retained.map(({ bankId }) => bankId)).size).toBe(1)
      const bankId = remote.retained[0]?.bankId
      assert(bankId)
      expect(remote.banks.get(bankId)?.name).toMatch(/^Grimoire [0-9a-f]{32}$/u)
    } else {
      expect(remote.retained.every(({ bankId }) => bankId === LEGACY_BANK)).toBe(true)
    }

    const retainBodies = remote.requests
      .filter(({ method, url }) => method === 'POST' && url.pathname.endsWith('/memories'))
      .map(({ body }) => JSON.stringify(body))
    expect(retainBodies).toHaveLength(2)
    for (const body of retainBodies) {
      expect(body).not.toContain('node-a')
      expect(body).not.toContain('node-b')
      expect(body).not.toContain('a-binding')
      expect(body).not.toContain('b-binding')
    }
    const metadata: Array<Record<string, string> | undefined> = []
    for (const request of remote.requests) {
      if (request.method !== 'POST' || !request.url.pathname.endsWith('/memories')) continue
      const body = request.body
      if (body === null || typeof body !== 'object' || !('items' in body)) continue
      const items = body.items
      if (!Array.isArray(items) || items.length === 0) continue
      const item: unknown = items[0]
      if (item === null || typeof item !== 'object' || !('metadata' in item)) continue
      const itemMetadata = item.metadata
      if (
        itemMetadata !== null &&
        typeof itemMetadata === 'object' &&
        !Array.isArray(itemMetadata)
      ) {
        const record: Record<string, string> = {}
        for (const [key, value] of Object.entries(itemMetadata)) {
          if (typeof value === 'string') record[key] = value
        }
        metadata.push(record)
      }
    }
    const writerA = domainFor('writer-a')
    const writerB = domainFor('writer-b')
    expect(metadata).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          grimoire_legend_origin: originMarker(writerA, 'node-a'),
          grimoire_legend_writer: 'writer-a',
        }),
        expect.objectContaining({
          grimoire_legend_origin: originMarker(writerB, 'node-b'),
          grimoire_legend_writer: 'writer-b',
        }),
      ]),
    )

    // Credential rotation for the same trusted data domain keeps the same remote identity.
    a.close()
    const rotated = shared(remote, 'writer-a', bankMode, {
      apiKey: 'rotated-api-credential',
      provisionBanks: bankMode === 'per-space',
    })
    expect((await rotated.execute(ctxA, recall)).items?.map(({ text }) => text).toSorted()).toEqual(
      ['alpha fact', 'beta fact'],
    )

    // A different mapping space does not see another project's shared facts.
    const otherSpace = context({
      space: 'project:other',
      binding: 'other-binding',
      canWrite: false,
      nodeId: 'node-a',
    })
    expect((await rotated.execute(otherSpace, recall)).items).toEqual([])
  },
)

it('requires explicit owner creation for per-space Banks and rejects foreign owners', async () => {
  const remote = await fixture()
  const ctx = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
  const reader = shared(remote, 'writer-reader', 'per-space')
  await expect(
    reader.execute(ctx, { action: 'retain', text: 'not allowed' }),
  ).rejects.toMatchObject(rejected)
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toEqual([])

  const owner = shared(remote, 'writer-owner', 'per-space', { provisionBanks: true })
  expect((await owner.execute(ctx, { action: 'retain', text: 'owned fact' })).status).toBe(
    'accepted',
  )
  const created = remote.retained[0]
  assert(created)
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)

  expect((await reader.execute({ ...ctx, canWrite: false }, recall)).items).toEqual([
    expect.objectContaining({ text: 'owned fact' }),
  ])
  expect((await reader.execute(ctx, { action: 'retain', text: 'reused fact' })).status).toBe(
    'accepted',
  )
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
  expect(remote.retained.every(({ bankId }) => bankId === created.bankId)).toBe(true)

  const bank = remote.banks.get(created.bankId)
  assert(bank)
  bank.name = 'foreign owner'
  await expect(
    reader.execute(ctx, { action: 'retain', text: 'must not reclaim' }),
  ).rejects.toMatchObject(rejected)
  await expect(owner.execute(ctx, recall)).rejects.toMatchObject(rejected)
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
})

it('separates namespaces, credential rotation and unverified source keys', async () => {
  const remote = await fixture()
  const ctx = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
  const reader = { ...ctx, canWrite: false }
  const writer = shared(remote, 'writer-a', 'shared')
  await writer.execute(ctx, { action: 'retain', text: 'tenant one fact' })

  const rotated = shared(remote, 'writer-a', 'shared', { apiKey: 'rotated-credential' })
  expect((await rotated.execute(reader, recall)).items?.map(({ text }) => text)).toEqual([
    'tenant one fact',
  ])

  const otherTenant = shared(remote, 'writer-a', 'shared', { namespace: 'tenant-two' })
  expect((await otherTenant.execute(reader, recall)).items).toEqual([])

  const wrongKey = shared(remote, 'writer-a', 'shared', { sourceKey: 'different-source-key' })
  expect((await wrongKey.execute(reader, recall)).items).toEqual([])

  const wrongProject = {
    ...reader,
    space: 'project:other',
  }
  expect((await writer.execute(wrongProject, recall)).items).toEqual([])

  const denied = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a', canWrite: false })
  await expect(
    writer.execute(denied, { action: 'retain', text: 'denied write' }),
  ).rejects.toMatchObject({ code: 'target_denied' })
})

it('recalls native facts by their current tag across pages without assigning a writer', async () => {
  const remote = await fixture()
  const store = shared(remote, 'reader', 'shared')
  const ctx = context({ space: SPACE, nodeId: 'laptop' })
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const tag = sourceTag(domainFor(), SPACE)
  const other = sourceTag(domainFor(), 'node:laptop')
  const native: TestFact = {
    id: randomUUID(),
    text: 'release branch is stable',
    fact_type: 'world',
    document_id: 'notes/old-app',
    metadata: { project: 'old-app' },
    tags: [tag],
    state: 'valid',
    updated_at: REFRESHED,
  }
  for (let index = 0; index < 1024; index++) {
    const id = randomUUID()
    bank.facts.set(id, { ...native, id, text: `prior note ${index}` })
  }
  bank.facts.set(native.id, native)
  const page = await store.execute(ctx, { ...recall, limit: 1025 })
  expect(page.items).toHaveLength(1025)
  const item = page.items?.find(({ id }) => id === native.id)
  assert(item)
  expect(item.text).toBe(native.text)
  expect(item.actions).toEqual([])
  expect(item.sourceId).toBeUndefined()
  expect(item.differentEnvironment).toBeUndefined()
  expect(store.current(SPACE, item)).toBe(true)
  await expect(
    store.execute(ctx, { action: 'forget', id: item.id, revision: item.revision }),
  ).rejects.toMatchObject({ code: 'precondition_failed', data: { reason: 'not_owner' } })

  // Ranked hits have no current revision. The scoped listing supplies it, not the ranking.
  remote.controls.before = (req, res) => {
    if (!req.url.pathname.endsWith('/memories/recall')) return false
    reply(res, {
      results: [
        {
          id: native.id,
          text: native.text,
          type: 'world',
          document_id: native.document_id,
          tags: [tag],
        },
      ],
    })
    return true
  }
  const query = { ...recall, query: 'release branch' }
  expect((await store.execute(ctx, query)).items).toEqual([item])
  native.tags = [other]
  expect((await store.execute(ctx, query)).items).toEqual([])
  const node = context({ space: 'node:laptop' })
  expect((await store.execute(node, recall)).items?.map(({ id }) => id)).toEqual([native.id])
  native.tags = [tag, other]
  expect((await store.execute(node, recall)).items).toEqual([])
  native.tags = [other]
  native.state = 'invalidated'
  expect((await store.execute(node, recall)).items).toEqual([])
  expect(remote.requests.some(({ method }) => method === 'PATCH' || method === 'DELETE')).toBe(
    false,
  )
})

it('never admits same-tag metadata spoofs, missing documents, or mismatched document versions', async () => {
  const remote = await fixture()
  const writer = shared(remote, 'writer-a', 'shared', { provisionBanks: true })
  const ctx = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
  const reader = {
    ...context({ space: SPACE, binding: 'c-binding', nodeId: 'node-c' }),
    canWrite: false,
  }
  await writer.execute(ctx, { action: 'retain', text: 'genuine fact' })
  const source = remote.retained[0]
  assert(source)
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const genuine = [...bank.facts.values()][0]
  assert(genuine)
  const domain = domainFor('writer-a')
  const tag = sourceTag(domain, SPACE)
  assert(genuine.tags[0] === tag)
  const documentId = genuine.document_id
  assert(documentId)
  const genuineRevision = genuine.metadata?.grimoire_legend_revision
  assert(genuineRevision)

  const forgedRow: TestFact = {
    ...genuine,
    id: randomUUID(),
    document_id: randomUUID(),
    text: 'same-tag forged proof',
    metadata: { ...genuine.metadata, grimoire_legend_proof: '0'.repeat(64) },
    updated_at: REFRESHED,
  }
  const legacyRow: TestFact = {
    ...genuine,
    id: randomUUID(),
    document_id: randomUUID(),
    text: 'legacy metadata alone',
    metadata: { grimoire_legend_revision: genuineRevision },
    updated_at: REFRESHED,
  }
  const copiedProof: TestFact = {
    ...genuine,
    id: randomUUID(),
    document_id: randomUUID(),
    text: 'proof replayed on another document',
    updated_at: REFRESHED,
  }
  bank.facts.set(forgedRow.id, forgedRow)
  bank.facts.set(legacyRow.id, legacyRow)
  bank.facts.set(copiedProof.id, copiedProof)
  expect((await writer.execute(reader, recall)).items?.map(({ text }) => text)).toEqual([
    'genuine fact',
  ])
  bank.facts.delete(forgedRow.id)
  bank.facts.delete(legacyRow.id)
  bank.facts.delete(copiedProof.id)

  // A valid proof whose document is absent is not admitted.
  remote.controls.before = (req, res) => {
    if (req.url.pathname !== `${BANKS}/${LEGACY_BANK}/documents`) return false
    reply(res, { items: [], total: 0, offset: 0, limit: Number(req.url.searchParams.get('limit')) })
    return true
  }
  expect((await writer.execute(reader, recall)).items).toEqual([])

  // The document count and the exact valid fact listing must agree.
  remote.controls.before = (req, res) => {
    if (req.url.pathname !== `${BANKS}/${LEGACY_BANK}/documents`) return false
    reply(res, {
      items: [
        {
          id: documentId,
          bank_id: LEGACY_BANK,
          tags: genuine.tags,
          document_metadata: genuine.metadata,
          memory_unit_count: 2,
        },
      ],
      total: 1,
      offset: 0,
      limit: Number(req.url.searchParams.get('limit')),
      total_is_estimate: false,
    })
    return true
  }
  expect((await writer.execute(reader, recall)).items).toEqual([])

  // A different authenticated document revision is not the listed fact's source version.
  const alternateMetadata = sourceMetadata(domain, {
    space: SPACE,
    id: documentId,
    origin: originMarker(domain, 'node-a'),
    writer: 'writer-a',
    revision: randomUUID(),
  })
  remote.controls.before = (req, res) => {
    if (req.url.pathname !== `${BANKS}/${LEGACY_BANK}/documents`) return false
    reply(res, {
      items: [
        {
          id: documentId,
          bank_id: LEGACY_BANK,
          tags: genuine.tags,
          document_metadata: alternateMetadata,
          memory_unit_count: 1,
        },
      ],
      total: 1,
      offset: 0,
      limit: Number(req.url.searchParams.get('limit')),
      total_is_estimate: false,
    })
    return true
  }
  expect((await writer.execute(reader, recall)).items).toEqual([])
  delete remote.controls.before
  expect((await writer.execute(reader, recall)).items?.map(({ text }) => text)).toEqual([
    'genuine fact',
  ])
})

it('checks all in-scope observation support for current fact and document evidence', async () => {
  const remote = await fixture()
  const writer = shared(remote, 'writer-a', 'shared', { provisionBanks: true })
  const ctx = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
  const reader = {
    ...context({ space: SPACE, binding: 'c-binding', nodeId: 'node-c' }),
    canWrite: false,
  }
  await writer.execute(ctx, { action: 'retain', text: 'first supporting fact' })
  const bank = remote.banks.get(LEGACY_BANK)
  assert(bank)
  const domain = domainFor('writer-a')
  const [firstRow] = [...bank.facts.values()]
  assert(firstRow)
  const secondId = randomUUID()
  const secondSourceId = randomUUID()
  const secondMetadata = sourceMetadata(domain, {
    space: SPACE,
    id: secondSourceId,
    origin: originMarker(domain, 'node-a'),
    writer: 'writer-a',
    revision: randomUUID(),
  })
  const secondRow: TestFact = {
    ...firstRow,
    id: secondId,
    document_id: secondSourceId,
    text: 'second supporting fact',
    metadata: secondMetadata,
  }
  bank.facts.set(secondId, secondRow)
  const foreignRow: TestFact = {
    ...firstRow,
    id: randomUUID(),
    document_id: randomUUID(),
    text: 'foreign tag fact',
    tags: ['other-tag'],
  }
  bank.facts.set(foreignRow.id, foreignRow)

  const observationId = randomUUID()
  const observation = (overrides: Partial<TestFact> = {}): TestFact => ({
    id: observationId,
    text: 'derived observation',
    fact_type: 'observation',
    tags: [sourceTag(domain, SPACE)],
    state: 'valid',
    updated_at: '2026-06-04T10:01:04.123450+00:00',
    source_memory_ids: [firstRow.id, secondId],
    ...overrides,
  })
  bank.facts.set(observationId, observation())
  const valid = await writer.execute(reader, recall)
  expect(valid.items?.map(({ kind, text }) => [kind, text]).toSorted()).toEqual([
    ['fact', 'first supporting fact'],
    ['fact', 'second supporting fact'],
    ['observation', 'derived observation'],
  ])

  bank.facts.set(observationId, observation({ source_memory_ids: [firstRow.id, foreignRow.id] }))
  expect(
    (await writer.execute(reader, recall)).items?.some(({ kind }) => kind === 'observation'),
  ).toBe(false)
  bank.facts.set(observationId, observation({ tags: [sourceTag(domain, SPACE), 'other-tag'] }))
  expect(
    (await writer.execute(reader, recall)).items?.some(({ kind }) => kind === 'observation'),
  ).toBe(true)
  bank.facts.set(observationId, observation({ updated_at: '2026-06-04T10:01:00.000000+00:00' }))
  expect(
    (await writer.execute(reader, recall)).items?.some(({ kind }) => kind === 'observation'),
  ).toBe(false)
  bank.facts.set(observationId, observation({ source_memory_ids: [firstRow.id, randomUUID()] }))
  expect(
    (await writer.execute(reader, recall)).items?.some(({ kind }) => kind === 'observation'),
  ).toBe(false)

  // Losing a previously verified scoped fact does not turn it into an opaque foreign reference.
  bank.facts.set(observationId, observation({ tags: [sourceTag(domain, SPACE), 'other-tag'] }))
  bank.facts.delete(secondId)
  expect(
    (await writer.execute(reader, recall)).items?.some(({ kind }) => kind === 'observation'),
  ).toBe(false)
  bank.facts.set(secondId, secondRow)

  // Matching derived knowledge still fails when one in-scope document cannot verify.
  remote.controls.before = (req, res) => {
    if (req.url.pathname !== `${BANKS}/${LEGACY_BANK}/documents`) return false
    const q = req.url.searchParams.get('q')
    if (q !== null && q !== secondSourceId) return false
    reply(res, { items: [], total: 0, offset: 0, limit: Number(req.url.searchParams.get('limit')) })
    return true
  }
  const unbacked = await writer.execute(reader, recall)
  expect(unbacked.items?.some(({ kind }) => kind === 'observation')).toBe(false)
  delete remote.controls.before
})

it('refuses cross-owner and cross-origin mutations while a fresh root owner can still correct', async () => {
  const remote = await fixture()
  const writerA = shared(remote, 'writer-a', 'shared', { provisionBanks: true })
  const writerB = shared(remote, 'writer-b', 'shared')
  const freshRoot = directory()
  const reopen = () =>
    remote.open(freshRoot, {
      bankMode: 'shared',
      writer: 'writer-a',
      namespace: NAMESPACE,
      sourceKey: SOURCE_KEY,
    })
  const writerAFresh = reopen()
  const writerAOtherOrigin = shared(remote, 'writer-a', 'shared')
  const ctxA = context({ space: SPACE, binding: 'a-binding', nodeId: 'node-a' })
  const ctxB = context({ space: SPACE, binding: 'b-binding', nodeId: 'node-b' })
  await writerA.execute(ctxA, { action: 'retain', text: 'owned by writer A' })
  const source = remote.retained[0]
  assert(source)

  const forB = await writerB.execute(ctxB, recall)
  const ownedItem = forB.items?.[0]
  assert(ownedItem?.id && ownedItem.revision)
  expect(ownedItem.sourceId).toBe(source.sourceId)
  const editRequest = {
    action: 'memory_edit',
    id: ownedItem.id,
    revision: ownedItem.revision,
    text: 'must be refused',
  } as const
  await expect(writerB.execute(ctxB, editRequest)).rejects.toMatchObject({
    code: 'precondition_failed',
  })
  await expect(
    writerB.execute(ctxB, { action: 'forget', id: ownedItem.id, revision: ownedItem.revision }),
  ).rejects.toMatchObject({ code: 'precondition_failed' })
  await expect(
    writerB.execute(ctxB, {
      action: 'memory_delete',
      scope: 'record',
      id: ownedItem.id,
      revision: ownedItem.revision,
    }),
  ).rejects.toMatchObject({ code: 'precondition_failed' })
  assert(ownedItem.sourceId && ownedItem.sourceRevision)
  await expect(
    writerB.execute(ctxB, {
      action: 'memory_delete',
      scope: 'source',
      id: source.sourceId,
      revision: ownedItem.sourceRevision,
    }),
  ).rejects.toMatchObject({ code: 'precondition_failed', data: { reason: 'not_owner' } })
  expect(ownedItem.actions).toEqual([])
  expect(remote.requests.some(({ method }) => method === 'PATCH' || method === 'DELETE')).toBe(
    false,
  )

  // Same writer but a different origin marker is also refused.
  const otherOrigin = context({ space: SPACE, binding: 'a2-binding', nodeId: 'node-x' })
  await writerAOtherOrigin.execute(otherOrigin, recall)
  await expect(writerAOtherOrigin.execute(otherOrigin, editRequest)).rejects.toMatchObject({
    code: 'precondition_failed',
  })
  expect(remote.requests.some(({ method }) => method === 'PATCH')).toBe(false)

  // The exact origin and writer can mutate from a fresh root without the old ledger.
  const ctxAFresh = context({ space: SPACE, binding: 'a-fresh-binding', nodeId: 'node-a' })
  const freshRecall = await writerAFresh.execute(ctxAFresh, recall)
  const freshItem = freshRecall.items?.[0]
  assert(freshItem?.id && freshItem.revision)
  const corrected = await writerAFresh.execute(ctxAFresh, {
    action: 'memory_edit',
    id: freshItem.id,
    revision: freshItem.revision,
    text: 'corrected by writer A',
  })
  expect(corrected.status).toBe('edited')
  expect(remote.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1)
  const afterEdit = await writerB.execute(ctxB, recall)
  expect(afterEdit.items?.map(({ text, revision }) => [text, revision])).toEqual([
    ['corrected by writer A', REFRESHED],
  ])
  expect((await writerAFresh.status(ctxAFresh, freshItem.id)).status).toBe('edited')
  const deletion = {
    action: 'memory_delete',
    scope: 'source',
    id: source.sourceId,
    revision: ownedItem.sourceRevision,
  } as const
  remote.controls.failDelete = true
  expect((await writerAFresh.execute(ctxAFresh, deletion)).status).toBe('pending_verify')
  writerAFresh.close()
  remote.controls.failDelete = false
  const restarted = reopen()
  const removed = await restarted.execute(ctxAFresh, deletion)
  expect(removed.status).toBe('deleted')
  expect((await restarted.status(ctxAFresh, source.sourceId)).status).toBe('deleted')
  expect((await writerB.execute(ctxB, recall)).items).toEqual([])
  expect((await shared(remote, 'writer-c', 'shared').execute(ctxB, recall)).items).toEqual([])
})

it('fences side-effecting provider calls by trusted writer and scope', async () => {
  const remote = await fixture()
  const domain = domainFor('writer-a')
  const client = new HindsightClient({
    url: remote.url,
    bank: LEGACY_BANK,
    bankMode: 'shared',
    namespace: NAMESPACE,
    writer: 'writer-a',
    sourceKey: SOURCE_KEY,
  })
  const signal = new AbortController().signal
  const wrongWriter = {
    key: sourceTag(domain, SPACE),
    space: SPACE,
    origin: originMarker(domain, 'node-a'),
    writer: 'writer-b',
    signal,
    check: () => {},
    verify: async () => {},
  }
  await expect(
    client.retain(
      wrongWriter,
      { id: randomUUID(), revision: randomUUID() },
      'never sent',
      randomUUID(),
    ),
  ).rejects.toMatchObject({ kind: 'rejected' })
  expect(remote.requests).toEqual([])

  const missingWriter = {
    key: sourceTag(domain, SPACE),
    space: SPACE,
    origin: originMarker(domain, 'node-a'),
    signal,
    check: () => {},
    verify: async () => {},
  }
  await expect(
    client.deleteSource(missingWriter, { id: randomUUID(), revision: randomUUID() }),
  ).rejects.toMatchObject({ kind: 'rejected' })
  expect(remote.requests).toEqual([])

  // Read-only recall does not require a current writer, only an authenticated space.
  const owner = {
    key: sourceTag(domain, SPACE),
    space: SPACE,
    origin: originMarker(domain, 'node-a'),
    writer: 'writer-a',
    signal,
    check: () => {},
    verify: async () => {},
  }
  await client.retain(
    owner,
    { id: randomUUID(), revision: randomUUID() },
    'owned through client',
    randomUUID(),
  )
  const reader = {
    key: sourceTag(domain, SPACE),
    space: SPACE,
    signal,
    check: () => {},
    verify: async () => {},
  }
  expect((await client.recall(reader, undefined, 5)).map(({ text }) => text)).toEqual([
    'owned through client',
  ])
})

it('binds managed sources to an explicitly configured sharing domain', () => {
  const base = { namespace: NAMESPACE, writer: 'writer-a', sourceKey: SOURCE_KEY }
  expect(parseSourceDomain({})).toBeUndefined()
  expect(() => parseSourceDomain({ namespace: NAMESPACE })).toThrow()
  expect(() => parseSourceDomain({ provisionBanks: true })).toThrow()
  expect(() => parseSourceDomain({ namespace: NAMESPACE, writer: 'w' })).toThrow()
  expect(() =>
    parseSourceDomain({ ...base, sourceKey: 'api-credential', apiKey: 'api-credential' }),
  ).toThrow()
  const domain = parseSourceDomain({ ...base })
  assert(domain)
  expect(domain.provisionBanks).toBe(false)
  expect(parseSourceDomain({ ...base, provisionBanks: true })?.provisionBanks).toBe(true)

  expect(sourceTag(domain, SPACE)).toBe(sourceTag(domainFor(), SPACE))
  expect(sourceTag(domain, SPACE)).not.toBe(sourceTag(domain, 'project:other'))
  const otherNamespace = parseSourceDomain({ ...base, namespace: 'other-team' })
  assert(otherNamespace)
  expect(sourceTag(otherNamespace, SPACE)).not.toBe(sourceTag(domain, SPACE))
  expect(sourceTag(domain, SPACE)).toMatch(/^lore-[0-9a-f]{64}$/u)

  const marker = originMarker(domain, 'node-a')
  expect(marker).not.toContain('node-a')
  expect(marker).toMatch(/^[0-9a-f]{64}$/u)
  expect(originMarker(domain, 'node-a')).toBe(marker)
  expect(originMarker(domain, 'node-b')).not.toBe(marker)
  expect(originMarker(otherNamespace, 'node-a')).not.toBe(marker)
  expect(originMarker(domain, 'node-a')).not.toBe(originMarker(domain, undefined))

  const fields = {
    space: SPACE,
    id: randomUUID(),
    origin: marker,
    writer: 'writer-a',
    revision: randomUUID(),
  }
  const metadata = sourceMetadata(domain, fields)
  const verified = verifySourceMetadata(domain, SPACE, fields.id, metadata)
  assert(verified)
  expect(verified).toMatchObject({
    revision: fields.revision,
    origin: fields.origin,
    writer: fields.writer,
  })
  expect(verified.proof).toMatch(/^[0-9a-f]{64}$/u)
  expect(verifySourceMetadata(domain, 'project:other', fields.id, metadata)).toBeUndefined()
  expect(verifySourceMetadata(domain, SPACE, randomUUID(), metadata)).toBeUndefined()
  expect(
    verifySourceMetadata(domainFor('writer-b', 'different-source-key'), SPACE, fields.id, metadata),
  ).toBeUndefined()
  expect(
    verifySourceMetadata(domain, SPACE, fields.id, {
      ...metadata,
      grimoire_legend_writer: 'writer-b',
    }),
  ).toBeUndefined()
  expect(
    verifySourceMetadata(domain, SPACE, fields.id, {
      grimoire_legend_revision: fields.revision,
    }),
  ).toBeUndefined()
})
