import { assert, expect, it } from 'vitest'

import { memorySpace, protocolTag, semanticTags } from '#legendlore/common/spaces'
import { MemoryError } from '#legendlore/index'

import {
  BANKS,
  REFRESHED,
  REVISION,
  context,
  directory,
  fixture,
  rankedHit,
} from './bank-fixture.js'
import { list, reply } from './http-fixture.js'

import type { ServerResponse } from 'node:http'

import type { OpenConfig, TestFact } from './bank-fixture.js'

const project = 'project:/github.com/fruit/orchard'
const query = 'How should the synthetic orchard be watered?'
const factText = 'The synthetic orchard is watered only on Wednesdays.'
const synthetic = 'Use Wednesday for the orchard, subject to verification.'
const reflect = { action: 'recall', automatic: true, enhance: 'reflect', query, limit: 3 } as const
const models = { action: 'recall', automatic: true, enhance: 'mental_models', limit: 3 } as const
const UNCACHED = { recallCacheMs: 0, mentalModelsCacheMs: 0 }

async function grounded(observations = false, space = project, options: OpenConfig = UNCACHED) {
  const remote = await fixture({ observations })
  const path = directory()
  const store = remote.open(path, options)
  const root = context({ space })
  await store.execute(root, { action: 'retain', text: factText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  assert(bank)
  const fact = bank.facts.values().next().value
  assert(fact)
  const evidence = { id: fact.id, revision: fact.updated_at }
  const reader = context({ space, canWrite: false })
  const base = `${BANKS}/${sent.bankId}`
  return { remote, path, store, root, reader, bank, fact, evidence, base }
}

function reflection(fact: TestFact, text = synthetic) {
  const { id, text: content, fact_type, tags, metadata, document_id } = fact
  return {
    text,
    based_on: {
      memories: [{ id, text: content, type: fact_type, tags, metadata, document_id }],
      mental_models: [],
      directives: [],
    },
    trace: {
      tool_calls: [
        {
          tool: 'recall',
          output: {
            // Hindsight's raw recall trace omits document_id and row revision.
            memories: [{ id, text: content, fact_type, tags, metadata }],
            chunks: {},
          },
        },
      ],
    },
  }
}

function shortPage(url: URL, res: ServerResponse, entries: readonly unknown[], size: number) {
  const offset = Number(url.searchParams.get('offset'))
  const limit = Math.min(size, Number(url.searchParams.get('limit')))
  reply(res, {
    items: entries.slice(offset, offset + limit),
    total: entries.length,
    offset,
    limit,
  })
}

function storedModel(bankId: string, fact: TestFact, id: string, content = synthetic) {
  return {
    id,
    bank_id: bankId,
    tags: semanticTags(fact.tags),
    last_refreshed_at: REFRESHED,
    last_full_refreshed_at: REFRESHED,
    last_refresh_failed_at: null,
    last_memory_seen_at: REVISION,
    is_page: false,
    is_stale: false,
    content,
    trigger: {
      mode: 'full',
      tags_match: 'all_strict',
      fact_types: ['world', 'experience'],
      exclude_mental_models: true,
      include_chunks: false,
    },
    reflect_response: {
      text: content,
      outcome: 'content_written',
      based_on: { [fact.fact_type]: [{ id: fact.id, text: fact.text, type: fact.fact_type }] },
      trace: { effective_mode: 'full', tool_calls: [{ tool: 'recall', result_count: 1 }] },
    },
  }
}

it.each([true, false])(
  'gives only automatic Reflect a scoped context (observations: %s)',
  async (observations) => {
    const { remote, store, reader, fact, evidence, base } = await grounded(observations)
    remote.controls.before = ({ url }, res) => {
      if (url.pathname !== `${base}/reflect`) return false
      reply(res, reflection(fact))
      return true
    }
    const manual = await store.execute(reader, { ...reflect, automatic: false })
    expect(manual.context).toBeUndefined()
    expect(remote.requests.some(({ url }) => url.pathname === `${base}/reflect`)).toBe(false)

    const result = await store.execute(reader, reflect)
    expect(result.items?.map(({ text }) => text)).toEqual([factText])
    expect(result.context).toEqual([{ kind: 'reflect', text: synthetic, evidence: [evidence] }])
    const item = result.context?.[0]
    assert(item)
    expect(store.currentContext(reader.space, item)).toBe(true)
    expect(store.currentContext('other-space', item)).toBe(false)
    expect(store.currentContext(reader.space, { ...item })).toBe(false)
    const calls = remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: {
        query,
        tags: [reader.space],
        tags_match: 'any_strict',
        fact_types: ['world', 'experience'],
        exclude_mental_models: true,
        apply_all_directives: false,
        include: { facts: {}, tool_calls: { output: true } },
      },
    })
    expect(calls[0]?.body).not.toHaveProperty('budget')
    expect(calls[0]?.body).not.toHaveProperty('max_tokens')
    expect(
      remote.requests.filter(({ url }) => url.pathname === `${base}/memories/recall`),
    ).toHaveLength(2)
    expect(remote.retained).toHaveLength(1)
  },
)

it.each(['trace', 'citation'] as const)(
  'rejects a Reflect %s that drops part of a fact scope even when both versions match recall',
  async (retagged) => {
    const full = memorySpace(['global', 'node:garden', project])
    const { remote, store, reader, fact, evidence, base } = await grounded(true, full)
    const ctx = { ...reader, space: memorySpace(['global', project]) }
    const request = { ...reflect, match: 'all' } as const
    let incorrect = false
    remote.controls.before = ({ url }, res) => {
      if (url.pathname !== `${base}/reflect`) return false
      const result = reflection(fact)
      if (incorrect) {
        const tags = fact.tags.filter((tag) => tag !== 'node:garden')
        if (retagged === 'trace') result.trace.tool_calls[0].output.memories[0].tags = tags
        else result.based_on.memories[0].tags = tags
      }
      reply(res, result)
      return true
    }
    expect((await store.execute(ctx, request)).context).toEqual([
      { kind: 'reflect', text: synthetic, evidence: [evidence] },
    ])
    incorrect = true
    const result = await store.execute(ctx, request)
    expect(result.items?.map(({ text }) => text)).toEqual([factText])
    expect(result.context).toBeUndefined()
    expect(
      remote.requests.find(({ url }) => url.pathname === `${base}/reflect`)?.body,
    ).toMatchObject({ tags: ['global', project], tags_match: 'all_strict' })
  },
)

it('grounds a long Reflect answer in a fact beyond 100 rows across short pages', async () => {
  const { remote, store, reader, bank, fact, evidence, base } = await grounded()
  const answer = `${synthetic} `.repeat(100)
  bank.facts.delete(fact.id)
  for (let i = 0; i < 105; i++) {
    const id = `orchard-row-${i}`
    bank.facts.set(id, { ...fact, id, text: `Unrelated orchard note ${i}.` })
  }
  bank.facts.set(fact.id, fact)
  remote.controls.before = ({ url }, res) => {
    switch (url.pathname) {
      case `${base}/memories/recall`:
        reply(res, { results: [{ ...fact, type: fact.fact_type }] })
        return true
      case `${base}/memories/list`:
        shortPage(url, res, [...bank.facts.values()], 37)
        return true
      case `${base}/reflect`:
        reply(res, reflection(fact, answer))
        return true
      default:
        return false
    }
  }
  const result = await store.execute(reader, { ...reflect, limit: 1 })
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toEqual([{ kind: 'reflect', text: answer, evidence: [evidence] }])
})

it.each([
  'unattributed tool input',
  'raw chunk input',
  'stale revision',
  'enhancement unavailable',
] as const)('discards unproven context on %s without returning a stale fact', async (fault) => {
  const { remote, store, reader, fact, base } = await grounded()
  remote.controls.before = ({ url }, res) => {
    if (url.pathname !== `${base}/reflect`) return false
    if (fault === 'enhancement unavailable') {
      reply(res, { detail: 'do not leak optional failure diagnostics' }, 503)
      return true
    }
    const memories = [{ ...fact }]
    if (fault === 'unattributed tool input') {
      // The selected citation is fine, but the LLM saw this unproven memory as well.
      memories.push({
        ...fact,
        id: 'foreign-fact',
        tags: ['wrong-space'],
        text: 'cross-scope lure',
      })
    }
    if (fault === 'stale revision') fact.updated_at = REFRESHED
    reply(res, {
      text: synthetic,
      based_on: {
        memories: [{ ...fact, type: fact.fact_type }],
        mental_models: [],
        directives: [],
      },
      trace: {
        tool_calls: [
          {
            tool: 'recall',
            output: {
              memories,
              ...(fault === 'raw chunk input'
                ? { chunks: { unproven: { text: 'unproven source text' } } }
                : {}),
            },
          },
        ],
      },
    })
    return true
  }
  const result = await store.execute(reader, reflect)
  expect(result.source).toBe('hindsight')
  expect(result.items?.map(({ text }) => text)).toEqual(
    fault === 'stale revision' ? [] : [factText],
  )
  expect(result.context).toBeUndefined()
  expect(remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)).toHaveLength(1)
})

it.each([
  'a corrected fact',
  'forgotten support',
  'an invalidation during document proof',
  'a deleted source',
  'an incomplete document lookup',
] as const)('keeps unrelated ordinary recall when Reflect encounters %s', async (change) => {
  const remote = await fixture()
  const options = {
    ...UNCACHED,
    namespace: 'shared-enhancement',
    sourceKey: 'fixture-proof-key',
  } as const
  const writer = remote.open(directory(), { ...options, writer: 'writer' })
  const independentText = 'The neighbouring plot needs no watering.'
  await writer.execute(context(), { action: 'retain', text: factText })
  await writer.execute(context(), { action: 'retain', text: independentText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  assert(bank)
  const [fact, independent] = bank.facts.values()
  assert(fact && independent)
  const sibling = { ...fact, id: 'unchanged-sibling', text: 'The orchard has a fence.' }
  const derived: TestFact = {
    id: 'dependent-observation',
    fact_type: 'observation',
    text: 'The orchard has a weekly watering routine.',
    tags: fact.tags,
    state: 'valid',
    updated_at: REVISION,
    source_memory_ids: [fact.id],
  }
  bank.facts.set(sibling.id, sibling)
  bank.facts.set(derived.id, derived)
  const reader = remote.open(directory(), { ...options, writer: 'other' })
  const ctx = context({ canWrite: false })
  const request = { ...reflect, limit: 4 }
  let synthesis = false
  let pending = false
  remote.controls.before = ({ url }, res) => {
    if (change === 'forgotten support' && url.pathname.endsWith('/memories/recall')) {
      const ranked = [independent, sibling, derived]
      reply(res, { results: ranked.map(rankedHit) })
      return true
    }
    if (url.pathname.endsWith('/reflect')) {
      synthesis = true
      reply(res, {
        text: synthetic,
        based_on: {
          memories: [{ ...fact, type: fact.fact_type }],
          mental_models: [],
          directives: [],
        },
        trace: { tool_calls: [{ tool: 'recall', output: { memories: [fact], chunks: {} } }] },
      })
      if (pending && change === 'forgotten support') {
        fact.state = 'invalidated'
        pending = false
      }
      return true
    }
    if (!synthesis || !pending) return false
    if (change === 'an invalidation during document proof') {
      if (url.searchParams.get('document_id') === sent.sourceId) {
        fact.state = 'invalidated'
        pending = false
      }
      return false
    }
    if (!url.pathname.endsWith('/documents') || url.searchParams.get('q') !== sent.sourceId)
      return false
    pending = false
    if (change === 'an incomplete document lookup') {
      reply(res, {
        items: [],
        total: 1,
        limit: Number(url.searchParams.get('limit')),
        offset: 0,
      })
      return true
    }
    if (change === 'a deleted source') {
      bank.facts.delete(fact.id)
      bank.facts.delete(sibling.id)
    } else if (change === 'a corrected fact') {
      fact.text = 'Corrected between listing and document lookup'
      fact.updated_at = REFRESHED
    }
    return false
  }
  const all = [independentText, sibling.text, derived.text]
  if (change !== 'forgotten support') all.unshift(factText)
  const before = await reader.execute(ctx, request)
  expect(before.items?.map(({ text }) => text)).toEqual(all)
  expect(before.context?.[0]?.text).toBe(synthetic)

  synthesis = false
  pending = true
  const result = await reader.execute(ctx, request)
  expect(result.context).toBeUndefined()
  expect(pending).toBe(false)
  const surviving = [independentText]
  if (change !== 'a deleted source') surviving.push(sibling.text)
  expect(result.items?.map(({ text }) => text)).toEqual(
    change === 'an incomplete document lookup' ? all : surviving,
  )
})

it.each([
  ['reflect', reflect],
  ['mental-models', models],
] as const)('keeps ordinary facts when %s is not supported', async (route, request) => {
  const { remote, store, reader, base } = await grounded(true)
  remote.controls.before = ({ url }, res) => {
    if (url.pathname !== `${base}/${route}`) return false
    reply(res, {}, 404)
    return true
  }
  const result = await store.execute(reader, request)
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toBeUndefined()
})

it.each([
  ['reflect', reflect, 401],
  ['mental-models', models, 403],
] as const)(
  'does not turn an authorization error on %s into successful recall',
  async (route, request, status) => {
    const { remote, store, reader, base } = await grounded(true)
    remote.controls.before = ({ url }, res) => {
      if (url.pathname !== `${base}/${route}`) return false
      reply(res, { detail: 'fixture authentication failure' }, status)
      return true
    }
    await expect(store.execute(reader, request)).rejects.toMatchObject({
      code: 'upstream_error',
      data: { reason: 'rejected' },
    })
    expect(remote.requests.filter(({ url }) => url.pathname === `${base}/${route}`)).toHaveLength(1)
  },
)

it('keeps ordinary recall when the earlier enhancement deadline interrupts a Reflect body', async () => {
  const { remote, store, reader, base } = await grounded()
  const optional = new AbortController()
  remote.controls.before = ({ url }, res) => {
    if (url.pathname !== `${base}/reflect`) return false
    res.writeHead(200, { 'content-type': 'application/json' }).write('{')
    optional.abort()
    return true
  }
  const result = await store.execute({ ...reader, enhancementSignal: optional.signal }, reflect)
  expect(result.source).toBe('hindsight')
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toBeUndefined()
  expect(reader.signal.aborted).toBe(false)
  expect(remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)).toHaveLength(1)
})

it('keeps ordinary recall when optional reauthorization expires before inference', async () => {
  const { remote, store, reader } = await grounded()
  const optional = new AbortController()
  const current = {
    ...reader,
    enhancementSignal: optional.signal,
    async verify(signal?: AbortSignal) {
      if (signal === undefined) return
      optional.abort()
      throw new MemoryError('cancelled', 'optional binding verification expired')
    },
  }
  const result = await store.execute(current, reflect)
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toBeUndefined()
  expect(remote.requests.some(({ url }) => url.pathname.endsWith('/reflect'))).toBe(false)
})

it.each([false, true])(
  'never lets stale entity metadata into Reflect (other fact type available: %s)',
  async (otherType) => {
    const { remote, root, store, reader, bank, fact, evidence, base } = await grounded()
    const original = { ...fact, entities: 'Original entity name' }
    bank.facts.set(fact.id, original)
    const support = {
      ...fact,
      id: 'experience-without-old-entities',
      text: 'The adjacent plot was watered yesterday.',
      fact_type: 'experience' as const,
    }
    if (otherType) {
      bank.facts.set(support.id, support)
      remote.controls.before = ({ url }, res) => {
        if (url.pathname !== `${base}/reflect`) return false
        reply(res, reflection(support, support.text))
        return true
      }
    }
    await store.execute(root, { action: 'recall' })
    const text = 'The orchard is watered on Thursdays.'
    await store.execute(root, { action: 'memory_edit', ...evidence, text })
    const result = await store.execute(reader, reflect)
    const calls = remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)
    if (otherType) {
      expect(result.items?.map((item) => item.text)).toEqual([text, support.text])
      expect(result.context).toEqual([
        {
          kind: 'reflect',
          text: support.text,
          evidence: [{ id: support.id, revision: support.updated_at }],
        },
      ])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.body).toMatchObject({ fact_types: ['experience'] })
    } else {
      expect(result.items?.map((item) => item.text)).toEqual([text])
      expect(result.context).toBeUndefined()
      expect(calls).toHaveLength(0)
    }
  },
)

it.each(['edited fact', 'same-type sibling'] as const)(
  'can ground Reflect in the %s after a clean edit',
  async (basis) => {
    const { remote, root, store, reader, bank, fact, evidence, base } = await grounded()
    const sibling = { ...fact, id: 'sibling', text: 'The orchard has a fence.' }
    bank.facts.set(sibling.id, sibling)
    await store.execute(root, { action: 'recall' })
    const text = 'The orchard is watered on Thursdays.'
    expect((await store.execute(root, { action: 'memory_edit', ...evidence, text })).status).toBe(
      'edited',
    )
    const support = basis === 'edited fact' ? fact : sibling
    remote.controls.before = ({ url }, res) => {
      if (url.pathname !== `${base}/reflect`) return false
      reply(res, reflection(support, support.text))
      return true
    }
    const result = await store.execute(reader, reflect)
    expect(result.context).toEqual([
      {
        kind: 'reflect',
        text: support.text,
        evidence: [{ id: support.id, revision: support.updated_at }],
      },
    ])
  },
)

it.each(['cancel', 'revoke'] as const)(
  'rejects a late enhancement after %s instead of granting the old binding',
  async (cause) => {
    const { remote, store, reader, base } = await grounded()
    const abort = new AbortController()
    let revoked = false
    const current = {
      ...reader,
      signal: abort.signal,
      async verify() {
        if (revoked) throw new MemoryError('target_denied', 'binding now points elsewhere')
      },
    }
    remote.controls.before = ({ url }, res) => {
      if (url.pathname !== `${base}/reflect`) return false
      if (cause === 'cancel') abort.abort()
      else revoked = true
      reply(res, {}, 503)
      return true
    }
    await expect(store.execute(current, reflect)).rejects.toMatchObject({
      code: cause === 'cancel' ? 'cancelled' : 'target_denied',
    })
  },
)

it('grounds Reflect and Mental Models in a current unsigned semantic fact', async () => {
  const remote = await fixture()
  const store = remote.open(directory(), {
    namespace: 'shared-enhancement',
    sourceKey: 'fixture-proof-key',
    writer: 'writer',
  })
  await store.execute(context(), { action: 'retain', text: factText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  assert(bank)
  const signed = bank.facts.values().next().value
  assert(signed)
  const fact = {
    ...signed,
    id: '00000000-0000-4000-8000-000000000001',
    document_id: 'native-document',
    metadata: { source: 'synthetic fixture' },
    tags: [context().space, 'history:imported'],
  }
  bank.facts.delete(signed.id)
  bank.facts.set(fact.id, fact)
  const base = `${BANKS}/${sent.bankId}`
  const model = storedModel(sent.bankId, fact, 'native-model')
  remote.controls.before = (req, res) => {
    switch (req.url.pathname) {
      case `${base}/reflect`:
        reply(res, reflection(fact))
        return true
      case `${base}/mental-models`:
        list(req, res, [model])
        return true
      case `${base}/mental-models/${model.id}`:
        reply(res, model)
        return true
      default:
        return false
    }
  }
  const reader = context({ canWrite: false })
  const evidence = [{ id: fact.id, revision: fact.updated_at }]
  expect((await store.execute(reader, reflect)).context).toEqual([
    { kind: 'reflect', text: synthetic, evidence },
  ])
  expect((await store.execute(reader, models)).context).toEqual([
    { kind: 'mental_model', text: synthetic, evidence },
  ])
})

it('proves Mental Models against their own semantic refresh scope within a wider recall', async () => {
  const space = memorySpace(['global', project])
  const { remote, store, reader, bank, fact, evidence, base } = await grounded(true, space)
  const modelPath = `${base}/mental-models`
  const bankId = base.slice(`${BANKS}/`.length)
  const newerOutsideModel = {
    ...fact,
    id: 'new-global-fact',
    document_id: 'native-document',
    text: 'An unrelated global fact was recorded.',
    tags: ['global'],
    metadata: {},
    updated_at: REFRESHED,
  }
  bank.facts.set(newerOutsideModel.id, newerOutsideModel)
  const legacy = {
    ...newerOutsideModel,
    id: 'legacy-global-fact',
    document_id: 'legacy-document',
    metadata: { grimoire_legend_revision: 'legacy-revision' },
  }
  bank.facts.set(legacy.id, legacy)
  const groundedModel = { ...storedModel(bankId, fact, 'project-model'), tags: [project] }
  const mismatchedModel = {
    ...groundedModel,
    id: 'wrong-refresh-scope',
    tags: ['global', 'project:outside'],
  }
  const decoy = { ...groundedModel, id: 'protocol-only-model', tags: [protocolTag] }
  const entries = [decoy, mismatchedModel, groundedModel]
  remote.controls.before = (req, res) => {
    if (req.url.pathname === modelPath) {
      list(req, res, entries)
      return true
    }
    const model = entries.find(({ id }) => req.url.pathname === `${modelPath}/${id}`)
    if (model === undefined) return false
    reply(res, model)
    return true
  }
  const result = await store.execute(reader, models)
  expect(result.context).toEqual([{ kind: 'mental_model', text: synthetic, evidence: [evidence] }])
  expect(remote.requests.some(({ url }) => url.pathname === `${modelPath}/${decoy.id}`)).toBe(false)

  legacy.tags = [project]
  expect((await store.execute(reader, models)).context).toBeUndefined()
})

it('fills the requested model limit across short pages after stale and invalid candidates', async () => {
  const { remote, store, reader, fact, evidence, base } = await grounded()
  const modelPath = `${base}/mental-models`
  const model = storedModel(base.slice(`${BANKS}/`.length), fact, 'existing-model')
  const long = `${synthetic} `.repeat(100)
  const valid = Array.from({ length: 6 }, (_, i) =>
    storedModel(
      model.bank_id,
      fact,
      `valid-model-${i}`,
      i === 0 ? long : `Model ${i}: ${synthetic}`,
    ),
  )
  const entries = [
    { ...model, id: 'stale-1', is_stale: true },
    { ...model, id: 'stale-2', is_stale: true },
    { ...model, id: 'foreign', bank_id: 'other-bank' },
    { ...model, id: 'vanished' },
    storedModel(model.bank_id, { ...fact, text: 'Not the current cited fact.' }, 'invalid'),
    ...valid,
  ]
  remote.controls.before = ({ url }, res) => {
    if (url.pathname === modelPath) {
      shortPage(url, res, entries, 2)
      return true
    }
    const detail = entries.find(({ id }) => url.pathname === `${modelPath}/${id}`)
    if (detail === undefined) return false
    if (detail.id === 'vanished') reply(res, {}, 404)
    else reply(res, detail)
    return true
  }
  const result = await store.execute(reader, { ...models, limit: 5 })
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toEqual(
    valid.slice(0, 5).map(({ content }) => ({
      kind: 'mental_model',
      text: content,
      evidence: [evidence],
    })),
  )
  expect(
    remote.requests.some(({ url }) =>
      ['stale-1', 'stale-2', 'foreign', 'valid-model-5'].some(
        (id) => url.pathname === `${modelPath}/${id}`,
      ),
    ),
  ).toBe(false)
})

it('reuses a scoped model across automatic queries, but not after refresh or invalidation', async () => {
  const { remote, store, root, reader, bank, fact, evidence, base } = await grounded(
    true,
    project,
    {
      recallCacheMs: 0,
      mentalModelsCacheMs: 600_000,
    },
  )
  const path = `${base}/mental-models`
  const model = storedModel(base.slice(`${BANKS}/`.length), fact, 'reusable-model')
  const globalText = 'The neighbouring plot is not irrigated.'
  const globalFact = {
    ...fact,
    id: 'global-note',
    document_id: 'global-journal',
    metadata: {},
    tags: ['global'],
    text: globalText,
  }
  bank.facts.set(globalFact.id, globalFact)
  let unavailable = true
  remote.controls.before = (request, response) => {
    const { url } = request
    if (url.pathname === `${path}/${model.id}`) {
      reply(response, model)
      return true
    }
    if (url.pathname !== path) return false
    if (!url.searchParams.getAll('tags').includes(project)) list(request, response, [])
    else if (unavailable) reply(response, {}, 503)
    else list(request, response, [model])
    return true
  }
  const firstQuery = { ...models, query }
  const anotherQuery = { ...models, query: 'Which day is the orchard irrigated?' }
  const failed = await store.execute(reader, firstQuery)
  expect(failed.items?.map(({ text }) => text)).toEqual([factText])
  expect(failed.context).toBeUndefined()
  unavailable = false
  const first = await store.execute(reader, firstQuery)
  const reused = await store.execute(reader, anotherQuery)
  expect(first.context).toEqual([{ kind: 'mental_model', text: synthetic, evidence: [evidence] }])
  expect(reused.context).toEqual(first.context)
  expect(reused.items?.map(({ text }) => text)).toEqual([factText])
  expect(
    remote.requests.filter(({ url }) => url.pathname === `${base}/memories/recall`),
  ).toHaveLength(3)
  const modelLists = () => remote.requests.filter(({ url }) => url.pathname === path)
  expect(modelLists()).toHaveLength(2) // Failed enhancement was not reused; successful evidence was.

  const separate = await store.execute({ ...reader, space: 'global' }, anotherQuery)
  expect(separate.items?.map(({ text }) => text)).toEqual([globalText])
  expect(separate.context).toBeUndefined()
  expect(modelLists().at(-1)?.url.searchParams.getAll('tags')).toEqual(['global'])

  const refreshed = await store.execute(reader, { ...anotherQuery, refresh: true })
  expect(refreshed.context).toEqual(first.context)
  expect(modelLists()).toHaveLength(4)
  expect(modelLists().at(-1)?.url.searchParams.getAll('tags')).toEqual([project])

  const management = await store.execute(root, { action: 'recall', query })
  const candidate = management.items?.[0]
  assert(candidate?.revision)
  expect(candidate.actions).toContain('memory_edit')
  const corrected = 'The synthetic orchard is now watered on Thursdays.'
  expect(
    (
      await store.execute(root, {
        action: 'memory_edit',
        id: candidate.id,
        revision: candidate.revision,
        text: corrected,
      })
    ).status,
  ).toBe('edited')
  const previous = refreshed.context?.[0]
  assert(previous)
  expect(store.currentContext(reader.space, previous)).toBe(false)

  const reread = await store.execute(reader, anotherQuery)
  expect(reread.items?.map(({ text }) => text)).toEqual([corrected])
  expect(reread.context).toBeUndefined()
  expect(modelLists()).toHaveLength(5)

  const latest = await store.execute(root, { action: 'recall' })
  const correctedItem = latest.items?.[0]
  assert(correctedItem?.revision)
  expect(
    (
      await store.execute(root, {
        action: 'forget',
        id: correctedItem.id,
        revision: correctedItem.revision,
      })
    ).status,
  ).toBe('forgotten')
  const after = await store.execute(reader, anotherQuery)
  expect(after.items).toEqual([])
  expect(after.context).toBeUndefined()
  expect(modelLists()).toHaveLength(6)
  expect(remote.requests.some(({ url }) => url.pathname === `${base}/reflect`)).toBe(false)
})

it.each([true, false])(
  'reads an existing model only until its evidence changes (observations: %s)',
  async (observations) => {
    const { remote, path, store, root, reader, fact, evidence, base } = await grounded(observations)
    const modelPath = `${base}/mental-models`
    const manual = await store.execute(reader, { ...models, automatic: false })
    expect(manual.items?.map(({ text }) => text)).toEqual([factText])
    expect(manual.context).toBeUndefined()
    expect(remote.requests.some(({ url }) => url.pathname === modelPath)).toBe(false)
    const missing = await store.execute(reader, models)
    expect(missing.items?.map(({ text }) => text)).toEqual([factText])
    expect(missing.context).toBeUndefined()
    const model = storedModel(base.slice(`${BANKS}/`.length), fact, 'existing-model')
    let sourceSetComplete = true
    let stale = false
    let appendOnDetail = false
    const bank = remote.banks.get(model.bank_id)
    assert(bank)
    const unseen = {
      ...fact,
      id: 'uncited-new-fact',
      text: 'A new fact arrived.',
      updated_at: REFRESHED,
    }
    remote.controls.before = (req, res) => {
      if (req.url.pathname === modelPath) {
        // A plausible decoy appears in a filtered list, but must not be dereferenced.
        list(req, res, [
          { ...model, id: 'foreign', bank_id: 'other-bank' },
          { ...model, is_stale: stale },
        ])
        return true
      }
      if (req.url.pathname !== `${modelPath}/${model.id}`) return false
      if (appendOnDetail) bank.facts.set(unseen.id, unseen)
      const extra = sourceSetComplete
        ? {}
        : {
            trace: { effective_mode: 'full', tool_calls: [{ tool: 'recall', result_count: 2 }] },
          }
      reply(res, { ...model, reflect_response: { ...model.reflect_response, ...extra } })
      return true
    }
    const proof = (await store.execute(reader, models)).context?.[0]
    assert(proof)
    expect(proof).toEqual({ kind: 'mental_model', text: synthetic, evidence: [evidence] })
    expect(
      remote.requests
        .find(({ url }) => url.pathname === modelPath)
        ?.url.searchParams.getAll('tags'),
    ).toEqual([reader.space])
    expect(remote.requests.some(({ url }) => url.pathname === `${modelPath}/foreign`)).toBe(false)

    model.content = `${synthetic}\n`
    expect((await store.execute(reader, models)).context?.[0]?.text.trimEnd()).toBe(synthetic)
    model.content = `${synthetic}\nAnother claim.`
    expect((await store.execute(reader, models)).context).toBeUndefined()
    model.content = synthetic

    // The detail view still says current, but its refresh missed a newer matching fact.
    appendOnDetail = true
    const updatedScope = await store.execute(reader, models)
    expect(updatedScope.items?.map(({ text }) => text)).toEqual([factText])
    expect(updatedScope.context).toBeUndefined()
    appendOnDetail = false
    bank.facts.delete(unseen.id)

    sourceSetComplete = false
    expect((await store.execute(reader, models)).context).toBeUndefined()
    sourceSetComplete = true
    stale = true
    expect((await store.execute(reader, models)).context).toBeUndefined()
    stale = false
    store.close()
    const reopened = remote.open(path, UNCACHED)
    expect(reopened.currentContext(reader.space, proof)).toBe(false)
    const fresh = (await reopened.execute(reader, models)).context?.[0]
    assert(fresh)
    expect(reopened.currentContext(reader.space, fresh)).toBe(true)

    await reopened.execute(root, { action: 'recall' })
    expect(
      (
        await reopened.execute(root, {
          action: 'memory_edit',
          ...evidence,
          text: 'The orchard is watered on Thursdays.',
        })
      ).status,
    ).toBe('edited')
    expect(reopened.currentContext(reader.space, fresh)).toBe(false)
    const corrected = await reopened.execute(reader, models)
    expect(corrected.context).toBeUndefined()
    const next = (await reopened.execute(root, { action: 'recall' })).items?.[0]
    assert(next?.revision)
    await reopened.execute(root, { action: 'forget', id: next.id, revision: next.revision })
    const forgotten = await reopened.execute(reader, models)
    expect(forgotten.items).toEqual([])
    expect(forgotten.context).toBeUndefined()
    expect(remote.requests.some(({ url }) => url.pathname.endsWith('/reflect'))).toBe(false)
    expect(
      remote.requests
        .filter(({ url }) => url.pathname.includes('/mental-models'))
        .every(({ method }) => method === 'GET'),
    ).toBe(true)
  },
)
