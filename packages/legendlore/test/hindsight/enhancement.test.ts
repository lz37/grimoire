import { assert, expect, it } from 'vitest'

import { MemoryError } from '#legendlore/index'

import { BANKS, REFRESHED, REVISION, context, directory, fixture } from './bank-fixture.js'
import { list, reply } from './http-fixture.js'

const query = 'How should the synthetic orchard be watered?'
const factText = 'The synthetic orchard is watered only on Wednesdays.'
const synthetic = 'Use Wednesday for the orchard, subject to verification.'
const reflect = { action: 'recall', automatic: true, enhance: 'reflect', query, limit: 3 } as const
const models = { action: 'recall', automatic: true, enhance: 'mental_models', limit: 3 } as const

async function grounded(bankMode: 'per-space' | 'shared' = 'per-space') {
  const remote = await fixture()
  const path = directory()
  const store = remote.open(path, { bankMode, rawlessBankGuard: true })
  const root = context()
  await store.execute(root, { action: 'retain', text: factText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  const fact = bank?.facts.values().next().value
  assert(fact)
  const evidence = { id: fact.id, revision: fact.updated_at }
  const reader = context({ canWrite: false })
  const base = `${BANKS}/${sent.bankId}`
  return { remote, path, store, root, reader, fact, evidence, base }
}

it('preserves ordinary recall and gives only automatic Reflect a separate read-only context', async () => {
  const { remote, store, reader, fact, evidence, base } = await grounded()
  remote.controls.before = ({ url }, res) => {
    if (url.pathname !== `${base}/reflect`) return false
    reply(res, {
      text: synthetic,
      based_on: {
        memories: [{ ...fact, type: fact.fact_type }],
        mental_models: [],
        directives: [],
      },
      trace: { tool_calls: [{ tool: 'recall', output: { memories: [fact], chunks: {} } }] },
    })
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
      tags: fact.tags,
      tags_match: 'exact',
      fact_types: ['world', 'experience'],
      exclude_mental_models: true,
      apply_all_directives: false,
      include: { facts: {}, tool_calls: { output: true } },
    },
  })
  expect(remote.retained).toHaveLength(1)
})

it.each(['unattributed tool input', 'stale revision', 'enhancement unavailable'] as const)(
  'keeps the qualified normal result on %s',
  async (fault) => {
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
        trace: { tool_calls: [{ tool: 'recall', output: { memories } }] },
      })
      return true
    }
    const result = await store.execute(reader, reflect)
    expect(result.source).toBe('hindsight')
    expect(result.items?.map(({ text }) => text)).toEqual([factText])
    expect(result.context).toBeUndefined()
    expect(remote.requests.filter(({ url }) => url.pathname === `${base}/reflect`)).toHaveLength(1)
  },
)

it('drops a synthesis when a shared fact changes during final document verification', async () => {
  const remote = await fixture()
  const options = {
    namespace: 'shared-enhancement',
    sourceKey: 'fixture-proof-key',
    bankMode: 'per-space',
    rawlessBankGuard: true,
  } as const
  const writer = remote.open(directory(), { ...options, writer: 'writer', provisionBanks: true })
  await writer.execute(context(), { action: 'retain', text: factText })
  const sent = remote.retained[0]
  assert(sent)
  const bank = remote.banks.get(sent.bankId)
  const fact = bank?.facts.values().next().value
  assert(fact)
  const reader = remote.open(directory(), { ...options, writer: 'other' })
  const ctx = context({ canWrite: false })
  let synthesis = false
  let change = false
  remote.controls.before = ({ url }, res) => {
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
      return true
    }
    if (synthesis && change && url.pathname.endsWith('/documents')) {
      fact.text = 'Corrected between listing and document lookup'
      fact.updated_at = REFRESHED
      change = false
    }
    return false
  }
  expect((await reader.execute(ctx, reflect)).context?.[0]?.text).toBe(synthetic)
  synthesis = false
  change = true
  expect((await reader.execute(ctx, reflect)).context).toBeUndefined()
  expect(change).toBe(false)
})
it('does not send Reflect in a shared Bank even if normal fact retrieval succeeds', async () => {
  const { remote, store, reader } = await grounded('shared')
  const result = await store.execute(reader, reflect)
  expect(result.items?.map(({ text }) => text)).toEqual([factText])
  expect(result.context).toBeUndefined()
  expect(remote.requests.some(({ url }) => url.pathname.endsWith('/reflect'))).toBe(false)
})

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

it('returns corrected facts in ordinary recall without sending their older entity metadata to Reflect', async () => {
  const { remote, root, store, reader, evidence } = await grounded()
  await store.execute(reader, { action: 'recall' })
  const text = 'The orchard is watered on Thursdays.'
  await store.execute(root, { action: 'memory_edit', ...evidence, text })
  const result = await store.execute(reader, reflect)
  expect(result.items?.map((item) => item.text)).toEqual([text])
  expect(result.context).toBeUndefined()
  expect(remote.requests.some(({ url }) => url.pathname.endsWith('/reflect'))).toBe(false)
})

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

it('reads only a fully attributable existing model, and never replays its context after correction or forgetting', async () => {
  const { remote, path, store, root, reader, fact, evidence, base } = await grounded()
  const modelPath = `${base}/mental-models`
  const model = {
    id: 'existing-model',
    bank_id: base.slice(`${BANKS}/`.length),
    tags: fact.tags,
    last_refreshed_at: REFRESHED,
    last_full_refreshed_at: REFRESHED,
    last_refresh_failed_at: null,
    last_memory_seen_at: REVISION,
    is_page: false,
    is_stale: false,
    content: synthetic,
    trigger: {
      mode: 'full',
      tags_match: 'exact',
      fact_types: ['world', 'experience'],
      exclude_mental_models: true,
      include_chunks: false,
    },
    reflect_response: {
      text: synthetic,
      outcome: 'content_written',
      based_on: { world: [{ id: fact.id, text: fact.text, type: fact.fact_type }] },
      trace: { effective_mode: 'full', tool_calls: [{ tool: 'recall', result_count: 1 }] },
    },
  }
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
    remote.requests.find(({ url }) => url.pathname === modelPath)?.url.searchParams.getAll('tags'),
  ).toEqual(fact.tags)
  expect(remote.requests.some(({ url }) => url.pathname === `${modelPath}/foreign`)).toBe(false)

  model.content = `${synthetic}\n`
  expect((await store.execute(reader, models)).context?.[0]?.text.trimEnd()).toBe(synthetic)
  model.content = `${synthetic}\nAnother claim.`
  expect((await store.execute(reader, models)).context).toBeUndefined()
  model.content = synthetic

  // A flag on the current trigger does not establish how this model was generated.
  const unguarded = remote.open(path)
  const unguardedRead = await unguarded.execute(reader, models)
  expect(unguardedRead.items?.map(({ text }) => text)).toEqual([factText])
  expect(unguardedRead.context).toBeUndefined()
  unguarded.close()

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
  const reopened = remote.open(path, { rawlessBankGuard: true })
  expect(reopened.currentContext(reader.space, proof)).toBe(false)
  const fresh = (await reopened.execute(reader, models)).context?.[0]
  assert(fresh)
  expect(reopened.currentContext(reader.space, fresh)).toBe(true)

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
  const next = corrected.items?.[0]
  assert(next)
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
})
