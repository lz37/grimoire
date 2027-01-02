import { assert, expect, it } from 'vitest'

import { MemoryError, createMemoryService } from '#legendlore/index'

import { BANKS, LEGACY_BANK, context, directory, fixture, receipt } from './bank-fixture.js'
import { reply } from './http-fixture.js'

import type { ServerResponse } from 'node:http'

import type { HindsightFixture } from './bank-fixture.js'

const recall = { action: 'recall' } as const
const rejected = { code: 'upstream_error', data: { reason: 'rejected' } }
const unavailable = { code: 'upstream_error', data: { reason: 'unavailable' } }

function puts(remote: HindsightFixture) {
  return remote.requests.filter(({ method }) => method === 'PUT')
}

function configProbes(remote: HindsightFixture) {
  return remote.requests.filter(({ url }) => url.pathname === `${BANKS}/${LEGACY_BANK}/config`)
}

function nextTurn(): Promise<void> {
  const turn = Promise.withResolvers<void>()
  setImmediate(turn.resolve)
  return turn.promise
}

async function waitForVersions(remote: HindsightFixture, count: number): Promise<void> {
  while (remote.requests.filter(({ url }) => url.pathname === '/version').length < count) {
    // oxlint-disable-next-line no-await-in-loop -- let each pending request reach the held HTTP probe
    await nextTurn()
  }
  await nextTurn()
  await nextTurn()
}

function holdFirstProbe(remote: HindsightFixture): Promise<ServerResponse> {
  const probe = Promise.withResolvers<ServerResponse>()
  let held = false
  remote.controls.before = ({ method, url }, res) => {
    if (method !== 'GET' || !url.pathname.endsWith('/config') || held) return false
    held = true
    probe.resolve(res)
    return true
  }
  return probe.promise
}

it('creates the configured Bank on first read without storing a placeholder memory', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  const target = context()
  expect((await store.execute(target, recall)).items).toEqual([])
  const writes = puts(remote)
  expect(writes).toHaveLength(1)
  expect(writes[0]?.url.pathname).toBe(`${BANKS}/${LEGACY_BANK}`)
  expect(writes[0]?.body).toEqual({})
  expect(remote.banks.has(LEGACY_BANK)).toBe(true)
  expect(remote.retained).toEqual([])
  expect(
    remote.requests.some(
      ({ method, url }) => method === 'POST' && url.pathname === `${BANKS}/${LEGACY_BANK}/memories`,
    ),
  ).toBe(false)
  expect(
    remote.requests.filter(({ url }) => url.pathname === `${BANKS}/${LEGACY_BANK}/config`),
  ).toHaveLength(1)

  expect((await store.execute(target, recall)).items).toEqual([])
  expect(puts(remote)).toHaveLength(1)
  expect(
    remote.requests.filter(({ url }) => url.pathname === `${BANKS}/${LEGACY_BANK}/config`),
  ).toHaveLength(1)
})

it('creates the configured Bank before the first retain and keeps every space in that Bank', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  const project = context()
  const node = context({ space: 'node:dev', binding: 'other-machine/work' })
  const [first, second] = await Promise.all([
    store.execute(project, { action: 'retain', text: 'project fact' }),
    store.execute(node, { action: 'retain', text: 'node fact' }),
  ])
  expect(first.status).toBe('accepted')
  expect(second.status).toBe('accepted')
  expect(puts(remote)).toHaveLength(1)
  expect(puts(remote)[0]?.url.pathname).toBe(`${BANKS}/${LEGACY_BANK}`)
  expect(configProbes(remote)).toHaveLength(1)
  expect([...new Set(remote.retained.map(({ bankId }) => bankId))]).toEqual([LEGACY_BANK])
  expect(remote.retained).toHaveLength(2)
})

it('reuses an existing Bank without overwriting its name, mission or settings', async () => {
  const remote = await fixture()
  const existing = remote.banks.get(LEGACY_BANK)
  assert(existing)
  existing.name = 'custom label'
  existing.mission = 'custom mission'
  existing.config = { store_document_text: false, custom: true }
  const store = remote.open(directory())
  const target = context()
  expect((await store.execute(target, recall)).items).toEqual([])
  expect(
    (await store.execute(target, { action: 'retain', text: 'existing bank fact' })).status,
  ).toBe('accepted')
  expect(puts(remote)).toEqual([])
  expect(existing.name).toBe('custom label')
  expect(existing.mission).toBe('custom mission')
  expect(existing.config).toEqual({ store_document_text: false, custom: true })
  expect(remote.retained.map(({ bankId }) => bankId)).toEqual([LEGACY_BANK])
})

it('creates the configured Bank once when two clients start concurrently', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const left = remote.open(directory())
  const right = remote.open(directory())
  const [first, second] = await Promise.all([
    left.execute(context({ binding: 'left-client' }), { action: 'retain', text: 'left fact' }),
    right.execute(context({ binding: 'right-client' }), { action: 'retain', text: 'right fact' }),
  ])
  expect(first.status).toBe('accepted')
  expect(second.status).toBe('accepted')
  expect(puts(remote)).toHaveLength(1)
  expect(remote.banks.has(LEGACY_BANK)).toBe(true)
  expect(remote.retained.map(({ bankId }) => bankId)).toEqual([LEGACY_BANK, LEGACY_BANK])
  expect(remote.banks.get(LEGACY_BANK)?.facts.size).toBe(2)
})

it('shares one Bank probe across concurrent calls on the same client', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const probe = holdFirstProbe(remote)
  const store = remote.open(directory())
  const first = store.execute(context({ binding: 'first' }), {
    action: 'retain',
    text: 'first fact',
  })
  const held = await probe
  const second = store.execute(context({ binding: 'second', space: 'node:dev' }), {
    action: 'retain',
    text: 'second fact',
  })
  await waitForVersions(remote, 2)
  reply(held, {}, 404)
  const [a, b] = await Promise.all([first, second])
  expect(a.status).toBe('accepted')
  expect(b.status).toBe('accepted')
  expect(configProbes(remote)).toHaveLength(1)
  expect(puts(remote)).toHaveLength(1)
  expect(remote.retained).toHaveLength(2)
})

it('reports cancelled for a waiting direct retain without disturbing the first call', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const probe = holdFirstProbe(remote)
  const store = remote.open(directory())
  const first = store.execute(context({ binding: 'first' }), {
    action: 'retain',
    text: 'first fact',
  })
  const held = await probe
  const caller = new AbortController()
  const second = store.execute(context({ binding: 'second', signal: caller.signal }), {
    action: 'retain',
    text: 'cancelled fact',
  })
  await waitForVersions(remote, 2)
  caller.abort()
  await expect(second).rejects.toMatchObject({ code: 'cancelled' })
  reply(held, {}, 404)
  expect((await first).status).toBe('accepted')
  expect(configProbes(remote)).toHaveLength(1)
  expect(puts(remote)).toHaveLength(1)
  expect(remote.retained).toHaveLength(1)
})

it('keeps a waiting caller authorization separate from the first call', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const probe = holdFirstProbe(remote)
  const store = remote.open(directory())
  const first = store.execute(context({ binding: 'first' }), {
    action: 'retain',
    text: 'first fact',
  })
  const held = await probe
  let denied = false
  const second = store.execute(
    context({
      binding: 'second',
      check() {
        if (denied) throw new MemoryError('target_denied', 'fixture binding revoked')
      },
    }),
    { action: 'retain', text: 'revoked fact' },
  )
  await waitForVersions(remote, 2)
  denied = true
  const secondRejected = expect(second).rejects.toMatchObject({ code: 'target_denied' })
  reply(held, {}, 404)
  expect((await first).status).toBe('accepted')
  await secondRejected
  expect(configProbes(remote)).toHaveLength(1)
  expect(puts(remote)).toHaveLength(1)
  expect(remote.retained).toHaveLength(1)
})

it('reports unavailable on a waiting provider deadline without cancelling the first client', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const probe = holdFirstProbe(remote)
  const firstStore = remote.open(directory())
  const first = firstStore.execute(context({ binding: 'first' }), {
    action: 'retain',
    text: 'first fact',
  })
  const held = await probe
  const secondStore = remote.open(directory(), { timeoutMs: 150 })
  const second = secondStore.execute(context({ binding: 'second' }), {
    action: 'retain',
    text: 'late fact',
  })
  await expect(second).rejects.toMatchObject(unavailable)
  reply(held, {}, 404)
  expect((await first).status).toBe('accepted')
  expect(configProbes(remote)).toHaveLength(1)
  expect(puts(remote)).toHaveLength(1)
  expect(remote.retained).toHaveLength(1)
})

it('retries a separate client with its own authorization after a peer creation failure', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const put = Promise.withResolvers<ServerResponse>()
  let held = false
  remote.controls.before = ({ method, url }, res) => {
    if (method !== 'PUT' || url.pathname !== `${BANKS}/${LEGACY_BANK}` || held) return false
    held = true
    put.resolve(res)
    return true
  }
  const denied = remote.open(directory(), { apiKey: 'denied-key' })
  const deniedWrite = denied.execute(context({ binding: 'denied' }), {
    action: 'retain',
    text: 'denied fact',
  })
  const heldPut = await put.promise
  const allowed = remote.open(directory(), { apiKey: 'allowed-key' })
  const allowedWrite = allowed.execute(context({ binding: 'allowed' }), {
    action: 'retain',
    text: 'allowed fact',
  })
  await waitForVersions(remote, 2)
  const deniedRejected = expect(deniedWrite).rejects.toMatchObject(rejected)
  reply(heldPut, {}, 403)
  await deniedRejected
  expect((await allowedWrite).status).toBe('accepted')
  expect(puts(remote)).toHaveLength(2)
  expect(remote.retained).toHaveLength(1)
  expect(remote.retained[0]?.bankId).toBe(LEGACY_BANK)
})

it.each([401, 403] as const)(
  'does not treat HTTP %s on the Bank probe as a missing Bank',
  async (status) => {
    const remote = await fixture()
    remote.banks.delete(LEGACY_BANK)
    const store = remote.open(directory())
    remote.controls.before = ({ url }, res) => {
      if (!url.pathname.endsWith('/config')) return false
      reply(res, {}, status)
      return true
    }
    await expect(
      store.execute(context(), { action: 'retain', text: 'denied write' }),
    ).rejects.toMatchObject(rejected)
    expect(puts(remote)).toEqual([])
    expect(remote.retained).toEqual([])
    expect(remote.banks.has(LEGACY_BANK)).toBe(false)
  },
)

it('does not treat an unavailable Bank probe as a missing Bank and retries later', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/config')) return false
    reply(res, {}, 503)
    return true
  }
  await expect(
    store.execute(context(), { action: 'retain', text: 'unavailable write' }),
  ).rejects.toMatchObject(unavailable)
  expect(puts(remote)).toEqual([])
  expect(remote.retained).toEqual([])

  delete remote.controls.before
  expect((await store.execute(context(), recall)).items).toEqual([])
  expect(puts(remote)).toHaveLength(1)
  expect(remote.banks.has(LEGACY_BANK)).toBe(true)
})

it('does not treat a network failure during the Bank probe as absence', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/config')) return false
    res.destroy()
    return true
  }
  await expect(
    store.execute(context(), { action: 'retain', text: 'network write' }),
  ).rejects.toMatchObject(unavailable)
  expect(puts(remote)).toEqual([])
  expect(remote.retained).toEqual([])
})

it.each([401, 403, 503] as const)(
  'fails without storing a memory when Bank creation is refused with HTTP %s',
  async (status) => {
    const remote = await fixture()
    remote.banks.delete(LEGACY_BANK)
    const store = remote.open(directory())
    remote.controls.before = ({ method }, res) => {
      if (method !== 'PUT') return false
      reply(res, {}, status)
      return true
    }
    await expect(
      store.execute(context(), { action: 'retain', text: 'must not arrive' }),
    ).rejects.toMatchObject(status === 503 ? unavailable : rejected)
    expect(puts(remote)).toHaveLength(1)
    expect(remote.retained).toEqual([])
    expect(remote.banks.has(LEGACY_BANK)).toBe(false)
  },
)

it('reconciles a lost Bank creation acknowledgement without a second creation or overwrite', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  const existing = remote.bank('server side default')
  existing.mission = 'server side mission'
  remote.controls.before = ({ method }, res) => {
    if (method !== 'PUT') return false
    remote.banks.set(LEGACY_BANK, existing)
    res.destroy()
    return true
  }
  await expect(
    store.execute(context(), { action: 'retain', text: 'not sent yet' }),
  ).rejects.toMatchObject(unavailable)
  expect(puts(remote)).toHaveLength(1)
  expect(remote.retained).toEqual([])

  delete remote.controls.before
  const result = await store.execute(context(), { action: 'retain', text: 'sent after retry' })
  expect(result.status).toBe('accepted')
  expect(puts(remote)).toHaveLength(1)
  expect(existing.name).toBe('server side default')
  expect(existing.mission).toBe('server side mission')
  expect(remote.retained.map(({ bankId }) => bankId)).toEqual([LEGACY_BANK])
})

it('does not create a missing Bank after authorization is revoked', async () => {
  const remote = await fixture()
  remote.banks.delete(LEGACY_BANK)
  const store = remote.open(directory())
  let denied = false
  const target = context({
    check() {
      if (denied) throw new MemoryError('target_denied', 'fixture binding revoked')
    },
  })
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/config')) return false
    denied = true
    reply(res, {}, 404)
    return true
  }
  await expect(
    store.execute(target, { action: 'retain', text: 'revoked write' }),
  ).rejects.toMatchObject({ code: 'target_denied' })
  expect(puts(remote)).toEqual([])
  expect(remote.retained).toEqual([])
})

it('rejects the removed Bank layout options', () => {
  const dir = directory()
  for (const [key, value] of [
    ['bankMode', 'shared'],
    ['bankMode', 'per-space'],
    ['bankMode', 'tag'],
    ['provisionBanks', false],
    ['provisionBanks', true],
  ] as const) {
    expect(() =>
      createMemoryService(dir, {
        provider: 'hindsight',
        options: { url: 'http://127.0.0.1:9', bank: LEGACY_BANK, [key]: value },
      }),
    ).toThrow(`Remove memory.options.${key}`)
  }
})

it('keeps the existing shared ledger domain across credential rotation', async () => {
  const remote = await fixture()
  const path = directory()
  const options = {
    namespace: 'shared-bank-fixture',
    writer: 'writer-a',
    sourceKey: 'fixture-source-key',
  }
  const target = context()
  const origin = remote.open(path, options)
  remote.controls.loseRetain = true
  const lostResult = await origin.execute(target, {
    action: 'retain',
    text: 'committed with no acknowledgement',
  })
  expect(lostResult.status).toBe('pending_verify')
  const lost = receipt(lostResult)
  origin.close()

  const rotated = remote.open(path, { ...options, apiKey: 'rotated-fixture-key' })
  expect((await rotated.status(target, lost.id, lost.revision)).status).toBe('ready')
  expect(remote.requests.at(-1)?.authorization).toBe('Bearer rotated-fixture-key')
  expect(puts(remote)).toEqual([])
})
