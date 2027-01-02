import { assert, expect, it } from 'vitest'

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
import type { Request } from './http-fixture.js'

const factText = 'The orchard is watered on Wednesdays.'
const correctedText = 'The orchard is watered on Thursdays.'
const synthesis = 'Use Wednesday for the orchard.'
const reflect = {
  action: 'recall',
  automatic: true,
  enhance: 'reflect',
  query: 'When is the orchard watered?',
} as const
const models = { action: 'recall', automatic: true, enhance: 'mental_models' } as const

async function orchard(options?: OpenConfig) {
  const remote = await fixture()
  const store = remote.open(directory(), options)
  await store.execute(context(), { action: 'retain', text: factText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  assert(bank)
  const fact = bank.facts.values().next().value
  assert(fact)
  const reader = context({ canWrite: false })
  const base = `${BANKS}/${sent.bankId}`
  return { remote, store, bank, bankId: sent.bankId, fact, reader, base }
}

function orchardModel(bankId: string, space: string, fact: TestFact) {
  return {
    id: 'orchard-model',
    bank_id: bankId,
    tags: [space],
    last_refreshed_at: REFRESHED,
    last_full_refreshed_at: REFRESHED,
    last_memory_seen_at: REVISION,
    is_page: false,
    is_stale: false,
    content: synthesis,
    trigger: {
      mode: 'full',
      tags_match: 'all_strict',
      fact_types: [fact.fact_type],
      exclude_mental_models: true,
      include_chunks: false,
    },
    reflect_response: {
      text: synthesis,
      outcome: 'content_written',
      based_on: { [fact.fact_type]: [{ id: fact.id, text: fact.text, type: fact.fact_type }] },
      trace: { effective_mode: 'full', tool_calls: [{ tool: 'recall', result_count: 1 }] },
    },
  }
}

it.each(['503', 'optional deadline on refresh'] as const)(
  'keeps a proof disproof when Reflect fails with %s',
  async (failure) => {
    const { remote, store, bank, fact, reader, base } = await orchard()
    const observation: TestFact = {
      id: 'watering-observation',
      text: 'The orchard has a Wednesday watering routine.',
      fact_type: 'observation',
      source_memory_ids: [fact.id],
      tags: [reader.space],
      updated_at: REVISION,
      state: 'valid',
    }
    bank.facts.set(observation.id, observation)
    const refresh = failure === 'optional deadline on refresh'
    if (refresh) {
      const warm = await store.execute(
        { ...reader, enhancementSignal: AbortSignal.abort() },
        reflect,
      )
      expect(warm.items?.map(({ id }) => id)).toEqual([fact.id, observation.id])
    }
    const independent: TestFact = {
      id: 'orchard-fence',
      document_id: 'orchard-survey',
      text: 'A fence surrounds the orchard.',
      fact_type: 'experience',
      tags: [reader.space],
      updated_at: REVISION,
      state: 'valid',
    }
    bank.facts.set(independent.id, independent)
    const optional = new AbortController()
    remote.controls.before = ({ url }, response) => {
      if (url.pathname === `${base}/memories/list`) {
        // The ranked request has already returned the old fact and its observation.
        Object.assign(fact, { text: correctedText, updated_at: REFRESHED, edited_at: REFRESHED })
      }
      if (url.pathname !== `${base}/reflect`) return false
      if (refresh) {
        response.writeHead(200, { 'content-type': 'application/json' }).write('{')
        optional.abort()
      } else reply(response, {}, 503)
      return true
    }

    const result = await store.execute(
      { ...reader, enhancementSignal: optional.signal },
      {
        ...reflect,
        refresh,
      },
    )
    expect(result.items).toMatchObject([{ id: independent.id, text: independent.text }])
    expect(result.context).toBeUndefined()
    expect(remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)).toHaveLength(1)
  },
)

it('rejects a cached Mental Model once a recent read observes its corrected fact', async () => {
  const { remote, store, fact, reader, base, bankId } = await orchard({
    mentalModelsCacheMs: 60_000,
  })
  const model = orchardModel(bankId, reader.space, fact)
  const modelPath = `${base}/mental-models`
  remote.controls.before = (request, response) => {
    if (request.url.pathname === modelPath) list(request, response, [model])
    else if (request.url.pathname === `${modelPath}/${model.id}`) reply(response, model)
    else return false
    return true
  }
  const initial = await store.execute(reader, { ...models, query: reflect.query })
  const proof = initial.context?.[0]
  assert(proof)
  expect(proof).toMatchObject({ text: synthesis, evidence: [{ id: fact.id, revision: REVISION }] })

  Object.assign(fact, { text: correctedText, updated_at: REFRESHED, edited_at: REFRESHED })
  const fresh = await store.execute(reader, { action: 'recall' })
  const corrected = { id: fact.id, text: correctedText, revision: REFRESHED }
  expect(fresh.items).toMatchObject([corrected])
  expect(store.currentContext(reader.space, proof)).toBe(false)

  const next = await store.execute(reader, models)
  expect(next.items).toMatchObject([corrected])
  expect(next.context).toBeUndefined()
})

it('shares Mental Model proof without sharing disproofs across ranked queries', async () => {
  const { remote, store, bank, fact, reader, base, bankId } = await orchard({
    recallCacheMs: 60_000,
  })
  const model = orchardModel(bankId, reader.space, fact)
  const modelPath = `${base}/mental-models`
  const first = { ...models, query: 'When is the north plot watered?' }
  const second = { ...models, query: 'When are both plots watered?' }
  const north: TestFact = {
    id: 'north-plot',
    document_id: 'north-journal',
    text: 'The north plot is watered on Mondays.',
    fact_type: 'experience',
    tags: [reader.space],
    updated_at: REVISION,
    state: 'valid',
  }
  const south: TestFact = {
    ...north,
    id: 'south-plot',
    document_id: 'south-journal',
    text: 'The south plot is watered on Tuesdays.',
  }
  bank.facts.set(north.id, north)
  bank.facts.set(south.id, south)

  const modelList = Promise.withResolvers<{ request: Request; response: ServerResponse }>()
  let holdModelList = true
  remote.controls.before = (request, response) => {
    const { url, body } = request
    if (url.pathname === `${base}/memories/recall`) {
      assert(body && typeof body === 'object' && 'query' in body)
      const rows = body.query === first.query ? [north] : [north, south]
      reply(response, { results: rows.map(rankedHit) })
    } else if (url.pathname === modelPath) {
      if (holdModelList) modelList.resolve({ request, response })
      else list(request, response, [model])
    } else if (url.pathname === `${modelPath}/${model.id}`) reply(response, model)
    else return false
    return true
  }

  const rankingOnly = { ...reader, enhancementSignal: AbortSignal.abort() }
  await store.execute(rankingOnly, first)
  north.text = 'The north plot is watered on Fridays.'
  north.updated_at = REFRESHED
  await store.execute(rankingOnly, second)
  south.text = 'The south plot is watered on Saturdays.'
  south.updated_at = REFRESHED

  const before = store.execute(reader, first)
  const { request, response } = await modelList.promise
  // The second ranking is warm, so it can join before this HTTP response reaches the SDK.
  const after = store.execute(reader, second)
  holdModelList = false
  list(request, response, [model])

  const [oldRanking, newRanking] = await Promise.all([before, after])
  expect(oldRanking.items).toEqual([])
  expect(newRanking.items).toMatchObject([{ id: north.id, text: north.text }])
  const grounded = [
    { kind: 'mental_model', text: synthesis, evidence: [{ id: fact.id, revision: REVISION }] },
  ]
  expect(oldRanking.context).toEqual(grounded)
  expect(newRanking.context).toEqual(grounded)
  expect(remote.requests.filter(({ url }) => url.pathname === modelPath)).toHaveLength(1)

  expect((await store.execute(reader, first)).items).toMatchObject([
    { id: north.id, text: north.text },
  ])
  expect((await store.execute(reader, second)).items).toMatchObject([
    { id: north.id, text: north.text },
    { id: south.id, text: south.text },
  ])
})

it('disconnects an in-flight Reflect request when the memory service closes', async () => {
  const { remote, store, reader, base } = await orchard({ timeoutMs: 60_000 })
  const arrived = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  remote.controls.before = ({ url }, response) => {
    if (url.pathname !== `${base}/reflect`) return false
    response.once('close', disconnected.resolve)
    arrived.resolve()
    return true
  }

  const result = Promise.allSettled([store.execute(reader, reflect)])
  await arrived.promise
  store.close()
  await disconnected.promise
  await result
})
