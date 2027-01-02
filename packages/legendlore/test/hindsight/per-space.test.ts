import { afterEach, assert, expect, it, vi } from 'vitest'

import { MemoryError } from '#legendlore/index'

import { BANKS, LEGACY_BANK, context, directory, fixture, receipt } from './bank-fixture.js'
import { reply } from './http-fixture.js'

const recall = { action: 'recall' } as const
const rejected = { code: 'upstream_error', data: { reason: 'rejected' } }

afterEach(() => {
  vi.restoreAllMocks()
})

it('creates one Bank for concurrent writes to a shared project, not for readers or new bindings', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
  const path = directory()
  const left = remote.open(path)
  const right = remote.open(path)
  const project = context({ nodeId: 'one' })
  const peer = context({ binding: 'another-node/other-checkout', nodeId: 'two' })
  const unconfirmed = context({ canWrite: false, space: 'same-alias-different-project' })
  expect((await left.execute(project, recall)).items).toEqual([])
  await expect(
    left.execute(unconfirmed, { action: 'retain', text: 'must never arrive' }),
  ).rejects.toMatchObject({ code: 'target_denied' })
  expect(remote.requests.some(({ method }) => method === 'PUT')).toBe(false)

  const [first, second] = await Promise.all([
    left.execute(project, { action: 'retain', text: 'left shared fact' }),
    right.execute(peer, { action: 'retain', text: 'right shared fact' }),
  ])
  const [leftSend, rightSend] = remote.retained
  expect(first.status).toBe('accepted')
  expect(second.status).toBe('accepted')
  expect(leftSend.bankId).toBe(rightSend.bankId)
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
  expect(leftSend.bankId).toMatch(/^grimoire-[a-f0-9]{32}$/u)
  expect(JSON.stringify(remote.requests.map(({ url }) => url.pathname))).not.toContain(
    project.binding,
  )
  expect((await right.execute(peer, recall)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: 'left shared fact', differentEnvironment: true }),
      expect.objectContaining({ text: 'right shared fact' }),
    ]),
  )

  const anotherProject = context({ ...unconfirmed, canWrite: true })
  expect((await left.execute(anotherProject, recall)).items).toEqual([])
  await left.execute(anotherProject, { action: 'retain', text: 'other project fact' })
  await left.execute(context({ space: 'authenticated-node-one' }), {
    action: 'retain',
    text: 'node fact',
  })
  const independent = remote.open(directory())
  await independent.execute(project, { action: 'retain', text: 'independent deployment fact' })
  expect(new Set(remote.retained.map(({ bankId }) => bankId)).size).toBe(4)
  const sharedTexts = (await left.execute(project, recall)).items?.map(({ text }) => text)
  sharedTexts?.sort()
  expect(sharedTexts).toEqual(['left shared fact', 'right shared fact'])
  right.close()
  left.close()
  const reopened = remote.open(path, { apiKey: 'rotated-fixture-key' })
  expect((await reopened.execute(project, recall)).items).toHaveLength(2)
  expect(remote.requests.at(-1)?.authorization).toBe('Bearer rotated-fixture-key')
})

it('finds the exact Bank and checks later aliases across pages of substring matches', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
  const store = remote.open(directory())
  const target = context()
  await store.execute(target, recall)
  const id = remote.requests.find(({ url }) => url.pathname === BANKS)?.url.searchParams.get('q')
  assert(id)
  for (let i = 0; i < 101; i++) remote.banks.set(`${id}-${i}`, remote.bank(`near match ${i}`))
  await store.execute(target, { action: 'retain', text: 'only the exact Bank' })
  expect((await store.execute(target, recall)).items?.map(({ text }) => text)).toEqual([
    'only the exact Bank',
  ])
  remote.banks.set('other', remote.bank('alias on the final page'))
  remote.aliases.set(id, 'other')
  await expect(store.execute(target, recall)).rejects.toMatchObject(rejected)
})

it('does not claim an occupied ID, follow an alias, or re-provision an established location', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
  const path = directory()
  const store = remote.open(path)
  const target = context()
  await store.execute(target, recall)
  const id = remote.requests.find(({ url }) => url.pathname === BANKS)?.url.searchParams.get('q')
  assert(id, 'the authorized space resolved an opaque Bank candidate')

  remote.banks.set(id, remote.bank('foreign owner'))
  await expect(store.execute(target, recall)).rejects.toMatchObject(rejected)
  await expect(
    store.execute(target, { action: 'retain', text: 'do not claim a foreign bank' }),
  ).rejects.toMatchObject(rejected)
  remote.banks.delete(id)
  remote.aliases.set(id, LEGACY_BANK)
  await expect(store.execute(target, recall)).rejects.toMatchObject(rejected)
  expect(remote.requests.some(({ method }) => method === 'PUT')).toBe(false)
  expect(remote.retained).toEqual([])
  remote.aliases.clear()
  remote.banks.set(id, remote.bank('hidden foreign owner'))
  remote.controls.before = ({ url }, res) => {
    if (url.pathname !== BANKS) return false
    // A tenant extension may filter list visibility; the exact probe still sees the Bank.
    reply(res, { banks: [], total: 0, limit: Number(url.searchParams.get('limit')), offset: 0 })
    return true
  }
  await expect(
    store.execute(target, { action: 'retain', text: 'do not claim a filtered bank' }),
  ).rejects.toMatchObject(rejected)
  expect(remote.banks.get(id)?.name).toBe('hidden foreign owner')
  expect(remote.retained).toEqual([])
  delete remote.controls.before
  remote.banks.delete(id)

  await store.execute(target, { action: 'retain', text: 'owner-established fact' })
  store.close()
  remote.banks.delete(id)
  const otherCredential = remote.open(path, { apiKey: 'different-tenant-fixture-key' })
  await expect(otherCredential.execute(target, recall)).rejects.toMatchObject(rejected)
  await expect(
    otherCredential.execute(target, { action: 'retain', text: 'do not re-provision' }),
  ).rejects.toMatchObject(rejected)
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
  expect(remote.retained).toHaveLength(1)
})

it('reconciles lost Bank creation acknowledgements in the original tenant without a second PUT', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
  const path = directory()
  const origin = remote.open(path, { apiKey: 'original-tenant' })
  const target = context()
  remote.controls.before = (req, res) => {
    if (req.method !== 'PUT' || req.authorization !== 'Bearer original-tenant') return false
    res.destroy()
    return true
  }
  await expect(
    origin.execute(target, { action: 'retain', text: 'not sent' }),
  ).rejects.toMatchObject({
    code: 'upstream_error',
    data: { reason: 'unavailable' },
  })
  origin.close()
  const put = remote.requests.find(({ method }) => method === 'PUT')
  assert(put)
  const body = put.body
  assert(
    body !== null && typeof body === 'object' && 'name' in body && typeof body.name === 'string',
  )
  const created = { id: put.url.pathname.slice(`${BANKS}/`.length), owner: body.name }
  delete remote.controls.before
  const different = remote.open(path, { apiKey: 'other-tenant' })
  await expect(
    different.execute(target, { action: 'retain', text: 'not redirected' }),
  ).rejects.toMatchObject(rejected)
  different.close()
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
  expect(remote.retained).toEqual([])

  // The original service now exposes the committed Bank and its Owner.
  remote.banks.set(created.id, remote.bank(created.owner))
  const reopened = remote.open(path, { apiKey: 'original-tenant' })
  expect(
    (await reopened.execute(target, { action: 'retain', text: 'explicit new write' })).status,
  ).toBe('accepted')
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1)
  expect(remote.retained.map(({ bankId }) => bankId)).toEqual([created.id])
})

it('fences first provisioning on current authorization', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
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
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toEqual([])
  expect(remote.retained).toEqual([])
})

it('does not provision a Bank during manual recall after an unprovisioned write', async () => {
  const remote = await fixture({ bankMode: 'per-space' })
  const store = remote.open(directory())
  const target = context()
  remote.controls.before = ({ url }, res) => {
    if (!url.pathname.endsWith('/config')) return false
    reply(res, {}, 503)
    return true
  }
  await expect(
    store.execute(target, { action: 'retain', text: 'pending write' }),
  ).rejects.toMatchObject({ code: 'upstream_error', data: { reason: 'unavailable' } })
  delete remote.controls.before
  expect((await store.execute(target, recall)).items).toEqual([])
  expect(remote.requests.filter(({ method }) => method === 'PUT')).toEqual([])
  expect(remote.retained).toEqual([])
})

it('does not move ambiguous submissions or pending deletions when switching Bank mode', async () => {
  // Cleanup is explicitly retried only after restoring the original namespace.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  const remote = await fixture({ bankMode: 'per-space' })
  const path = directory()
  const target = context()
  const legacy = remote.open(path, { bankMode: 'shared' })
  const toDelete = receipt(
    await legacy.execute(target, { action: 'retain', text: 'delete in legacy domain' }),
  )
  const remove = { action: 'memory_delete', scope: 'source', ...toDelete } as const
  remote.controls.failDelete = true
  expect((await legacy.execute(target, remove)).status).toBe('pending_verify')
  remote.controls.loseRetain = true
  const lostResult = await legacy.execute(target, {
    action: 'retain',
    text: 'committed with no acknowledgement',
  })
  expect(lostResult.status).toBe('pending_verify')
  const lost = receipt(lostResult)
  legacy.close()

  delete remote.controls.failDelete
  const isolated = remote.open(path)
  const marker = remote.requests.length
  const own = receipt(
    await isolated.execute(target, { action: 'retain', text: 'independent-mode fact' }),
  )
  await expect(isolated.status(target, lost.id, lost.revision)).rejects.toMatchObject({
    code: 'gone',
  })
  await expect(isolated.execute(target, remove)).rejects.toMatchObject({ code: 'gone' })
  expect((await isolated.execute(target, recall)).items?.map(({ text }) => text)).toEqual([
    'independent-mode fact',
  ])
  expect(
    remote.requests
      .slice(marker)
      .some(({ url }) => url.pathname.startsWith(`${BANKS}/${LEGACY_BANK}/`)),
  ).toBe(false)
  isolated.close()

  const restored = remote.open(path, { bankMode: 'shared' })
  expect((await restored.status(target, lost.id, lost.revision)).status).toBe('ready')
  expect((await restored.execute(target, remove)).status).toBe('deleted')
  const writes = remote.retained.filter(({ bankId }) => bankId === LEGACY_BANK)
  expect(writes.map(({ sourceId }) => sourceId)).toEqual([toDelete.id, lost.id])
  expect(remote.deleted).toEqual([toDelete.id])
  const reopened = remote.open(path)
  expect((await reopened.status(target, own.id, own.revision)).status).toBe('ready')
})
