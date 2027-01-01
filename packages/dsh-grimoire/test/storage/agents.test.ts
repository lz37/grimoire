import { CONTRACTS, executeContract, OPERATIONS, requireAgentAccess } from 'arcanist'
import { describe, expect, it } from 'vitest'

import {
  AGENT_ACCESS_DOMAIN,
  AGENT_ACCESS_SPEC,
  AGENT_ACCESS_TABLE,
  AGENT_ACCESS_REASON_STORAGE_UNAVAILABLE,
  DurableAgentAccessStore,
  attachAgentAccessStorage,
  decodeAccess,
  encodeAccess,
} from '#dsh-grimoire/storage/agents'

import type { AgentAccess, ToolContext } from 'arcanist'

import type { AgentAccessRecord, AgentTableLike } from '#dsh-grimoire/storage/agents'

/** One child policy: one allowed node and nothing else. */
const CHILD: AgentAccess = { permissions: { allow: [{ kind: 'node', node: 'lab' }] } }

/** One policy with both lists and a default, for the round-trip tests. */
const FULL: AgentAccess = {
  permissions: {
    allow: [{ kind: 'node', node: 'lab' }, { kind: 'global' }],
    deny: [{ kind: 'workspace', workspace: 'secret' }],
  },
  defaultTarget: { kind: 'workspace', workspace: 'repo' },
}

/**
 * One table over a plain map, shaped like the domain's KV handle.
 *
 * The switches are the point: the store must leave the medium untouched when a
 * write fails, and a read after a close must be refused rather than answered
 * from anything this process kept.
 */
class TestTable implements AgentTableLike {
  readonly records: Map<string, unknown>
  /** Every write the store issued, in call order. */
  readonly writes: string[] = []
  putFailure: Error | undefined
  updateFailure: Error | undefined
  deleteFailure: Error | undefined
  /** Held before `put` applies, so a test can race two registrations. */
  putGate: Promise<void> | undefined
  /** Held before `update` applies, so a test can detach mid-write. */
  updateGate: Promise<void> | undefined
  /** Set when the domain closed: the real handle refuses reads and writes. */
  closed = false
  #assertOpen(): void {
    if (this.closed) throw new Error('domain is closed')
  }

  constructor(records: Iterable<[string, unknown]> = []) {
    this.records = new Map(records)
  }

  get(agentId: string): unknown {
    this.#assertOpen()
    return this.records.get(agentId)
  }

  entries(): IterableIterator<[string, unknown]> {
    this.#assertOpen()
    return new Map(this.records).entries()
  }

  async put(agentId: string, record: AgentAccessRecord): Promise<void> {
    this.#assertOpen()
    if (this.putFailure !== undefined) throw this.putFailure
    await this.putGate
    this.writes.push(`put:${agentId}`)
    this.records.set(agentId, record)
  }

  async delete(agentId: string): Promise<boolean> {
    this.#assertOpen()
    if (this.deleteFailure !== undefined) throw this.deleteFailure
    this.writes.push(`delete:${agentId}`)
    return this.records.delete(agentId)
  }

  async update(
    agentId: string,
    transform: (current: unknown) => AgentAccessRecord,
  ): Promise<unknown> {
    this.#assertOpen()
    if (this.updateFailure !== undefined) throw this.updateFailure
    await this.updateGate
    const current = this.records.get(agentId)
    if (current === undefined) {
      throw Object.assign(new Error(`missing ${agentId}`), { code: 'missing-key' })
    }
    const next = transform(current)
    this.writes.push(`update:${agentId}`)
    this.records.set(agentId, next)
    return next
  }
}

/** The domain declaration the facility receives, as this fake reads it. */
interface FakeSpec {
  readonly name: string
  readonly version: number
  readonly layout?: string
  readonly tables: Record<string, unknown>
}

/**
 * A storage-domain facility with the parts the coordinator depends on: the name
 * lock that `get`/`open`/`close` maintain, and gates a test can hold an open or a
 * close on.
 *
 * The `face` object is created once, because the coordinator keys its slots by
 * facility identity — the same object the plugin context would hand out for the
 * life of the deployment.
 */
class FakeFacility {
  readonly specs: Array<{
    readonly name: string
    readonly version: number
    readonly layout?: string
    readonly tables: readonly string[]
  }> = []
  /** Every open and close, in completion order. */
  readonly events: string[] = []
  /** Tables the opened domain declares, by name. */
  readonly tables = new Map<string, AgentTableLike>()
  /** Held before an open completes. */
  openGate: Promise<void> | undefined
  /** Held before a close resolves. */
  closeGate: Promise<void> | undefined
  /** Refuse the next open with this error. */
  openFailure: Error | undefined
  /** Declare no tables at all. */
  omitTable = false
  /** The facility object the plugin context hands out. */
  readonly face: {
    get(name: string): unknown
    open(spec: FakeSpec): Promise<unknown>
  }
  readonly #open = new Map<string, unknown>()

  constructor(tables: Record<string, AgentTableLike> = {}) {
    for (const [name, table] of Object.entries(tables)) this.tables.set(name, table)
    this.face = {
      get: (name) => this.#open.get(name),
      open: async (spec) => {
        this.specs.push({
          name: spec.name,
          version: spec.version,
          layout: spec.layout,
          tables: Object.keys(spec.tables),
        })
        this.events.push(`open:${spec.name}`)
        await this.openGate
        if (this.openFailure !== undefined) throw this.openFailure
        const domain = {
          name: spec.name,
          table: (table: string) => (this.omitTable ? undefined : this.tables.get(table)),
          close: async () => {
            await this.closeGate
            this.events.push(`close:${spec.name}`)
            this.#open.delete(spec.name)
          },
        }
        this.#open.set(spec.name, domain)
        return domain
      },
    }
  }

  /** Pretend another owner already opened one domain name. */
  pretendOpen(name: string): void {
    this.#open.set(name, { name, table: () => new TestTable() })
  }
}

/** A plugin context whose `storageDomain` service is one fake facility. */
function contextOf(facility: FakeFacility): unknown {
  return { get: (service: string) => (service === 'storageDomain' ? facility.face : undefined) }
}

/** A store attached to one table; the shape every managed test starts from. */
function attached(table: TestTable): DurableAgentAccessStore {
  const store = new DurableAgentAccessStore()
  store.attach(table)
  return store
}

/** The stored record for one Agent, as the medium holds it. */
function recordOf(table: TestTable, agentId: string): unknown {
  return table.get(agentId)
}

async function defaultTargetThroughContract(store: DurableAgentAccessStore) {
  const contract = CONTRACTS.find((entry) => entry.name === 'get_default_target')
  const operation = OPERATIONS['default_target.get']
  if (contract === undefined || operation === undefined) {
    throw new Error('missing get_default_target')
  }
  return await executeContract(
    contract,
    operation,
    {},
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- get_default_target reads only agentId and the access record
    { agentId: 'child', access: store.get('child') } as ToolContext,
    { resolveTarget: () => undefined, authorizeTarget: () => undefined },
  )
}

/** Run one promise that must reject and return its failure. */
async function rejection(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => {
      throw new Error('expected the call to fail')
    },
    (error: unknown) => error,
  )
}

describe('agent access records', () => {
  it('round-trips both permission lists and the default target', () => {
    const record = encodeAccess(FULL)
    expect(record).toEqual({
      permissions: { allow: ['node:lab', 'global'], deny: ['ws:secret'] },
      defaultTarget: 'ws:repo',
    })
    expect(decodeAccess('child', record)).toEqual(FULL)
  })

  it('keeps an omitted allow list omitted rather than empty', () => {
    const record = encodeAccess({ permissions: { deny: [] } })
    expect(record).toEqual({ permissions: { deny: [] } })
    expect(decodeAccess('child', record)).toEqual({ permissions: { deny: [] } })
  })

  it('refuses a target spelling the grammar would not accept back', () => {
    expect(() =>
      encodeAccess({ permissions: { allow: [{ kind: 'node', node: 'bad name' }] } }),
    ).toThrowError(/must match/)
    expect(() =>
      encodeAccess({ permissions: { deny: [{ kind: 'node', node: 'global' }] } }),
    ).toThrowError(/reserved/)
  })

  it('refuses a stored record this layer cannot read', () => {
    for (const raw of [
      undefined,
      'a string',
      { permissions: { deny: [] }, extra: true },
      { permissions: { allow: 'node:lab' } },
      { permissions: { allow: ['not-a-target'] } },
      { permissions: { deny: [] }, defaultTarget: 'nowhere' },
    ]) {
      expect(() => decodeAccess('child', raw)).toThrowError(/refusing to read/)
    }
  })
})

describe('durable agent access store', () => {
  it('loads every stored policy on attach', () => {
    const table = new TestTable([
      ['child', encodeAccess(CHILD)],
      ['root', encodeAccess({ permissions: { deny: [] } })],
    ])
    const store = attached(table)
    expect(store.attached).toBe(true)
    expect(store.get('child')).toEqual(CHILD)
    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
  })

  it('recovers the same policies in a cold store over the same medium', async () => {
    const table = new TestTable()
    await attached(table).registerManaged('child', CHILD)
    expect(attached(table).get('child')).toEqual(CHILD)
  })

  it('persists a default target across a fresh store and clears the field', async () => {
    const table = new TestTable()
    const store = attached(table)
    await store.registerManaged('child', CHILD)
    await store.setDefaultTarget('child', { kind: 'workspace', workspace: 'repo' })
    expect(recordOf(table, 'child')).toEqual({
      permissions: encodeAccess(CHILD).permissions,
      defaultTarget: 'ws:repo',
    })
    expect(attached(table).get('child')).toEqual({
      ...CHILD,
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })

    const second = attached(table)
    await second.setDefaultTarget('child', undefined)
    expect(recordOf(table, 'child')).not.toHaveProperty('defaultTarget')
    expect(recordOf(table, 'child')).toEqual({ permissions: encodeAccess(CHILD).permissions })
    expect(attached(table).get('child')).toEqual(CHILD)
  })

  it('serves the persisted default through get_default_target after a cold store attach', async () => {
    const table = new TestTable()
    await attached(table).registerManaged('child', CHILD)
    await attached(table).setDefaultTarget('child', { kind: 'workspace', workspace: 'repo' })

    expect(await defaultTargetThroughContract(attached(table))).toMatchObject({
      value: { target: 'ws:repo' },
      text: 'default target: ws:repo',
    })
    await attached(table).setDefaultTarget('child', undefined)
    expect(await defaultTargetThroughContract(attached(table))).toMatchObject({
      value: { target: null },
      text: 'default target not set',
    })
  })

  it('never rewrites permissions when the default target moves', async () => {
    const table = new TestTable([['child', encodeAccess(FULL)]])
    const store = attached(table)
    await store.setDefaultTarget('child', { kind: 'global' })
    expect(recordOf(table, 'child')).toEqual({
      permissions: { allow: ['node:lab', 'global'], deny: ['ws:secret'] },
      defaultTarget: 'global',
    })
    // The index has no permissions mutator at all: the only writes it offers are
    // create and the default target.
    const surface = Object.getOwnPropertyNames(Object.getPrototypeOf(store))
    expect(surface.filter((key) => key.toLowerCase().includes('permission'))).toEqual([])
  })

  it('refuses a duplicate managed registration and keeps the first row', async () => {
    const table = new TestTable()
    const store = attached(table)
    await store.registerManaged('child', CHILD)
    const failure = await rejection(store.registerManaged('child', { permissions: { deny: [] } }))
    expect(failure).toMatchObject({ code: 'precondition_failed' })
    expect(recordOf(table, 'child')).toEqual(encodeAccess(CHILD))
    expect(store.get('child')).toEqual(CHILD)
  })

  it('serializes concurrent registrations for one id', async () => {
    const table = new TestTable()
    const store = attached(table)
    const results = await Promise.allSettled([
      store.registerManaged('child', CHILD),
      store.registerManaged('child', { permissions: { deny: [] } }),
    ])
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected'])
    expect(store.get('child')).toEqual(CHILD)
  })

  it('permits exactly one create across two stores over one table', async () => {
    const table = new TestTable()
    const gate = Promise.withResolvers<void>()
    table.putGate = gate.promise
    const first = attached(table)
    const second = attached(table)
    const registrations = Promise.allSettled([
      first.registerManaged('child', CHILD),
      second.registerManaged('child', { permissions: { deny: [] } }),
    ])
    gate.resolve()
    const results = await registrations
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected'])
    // The first registration is the row that survives, permissions included.
    expect(recordOf(table, 'child')).toEqual(encodeAccess(CHILD))
    expect(first.get('child')).toEqual(CHILD)
    expect(second.get('child')).toEqual(CHILD)
  })

  it('observes another store’s writes on the same table', async () => {
    const table = new TestTable()
    const first = attached(table)
    const second = attached(table)
    await first.registerManaged('child', CHILD)
    expect(second.get('child')).toEqual(CHILD)

    await second.setDefaultTarget('child', { kind: 'global' })
    expect(first.get('child')).toMatchObject({ defaultTarget: { kind: 'global' } })

    await first.remove('child')
    expect(second.get('child')).toBeUndefined()
  })

  it('refuses a policy it could not store and writes nothing', async () => {
    const table = new TestTable()
    const store = attached(table)
    await expect(
      store.registerManaged('child', {
        permissions: { allow: [{ kind: 'node', node: 'bad name' }] },
      }),
    ).rejects.toMatchObject({ code: 'target_invalid' })
    expect(table.writes).toEqual([])
    expect(store.get('child')).toBeUndefined()
  })

  it('leaves the medium untouched when the insert fails', async () => {
    const table = new TestTable()
    const store = attached(table)
    table.putFailure = new Error('medium is read-only')
    await expect(store.registerManaged('child', CHILD)).rejects.toThrow('medium is read-only')
    expect(store.get('child')).toBeUndefined()
    expect(table.records.has('child')).toBe(false)
  })

  it('serves the old default when the update fails', async () => {
    const table = new TestTable([['child', { ...encodeAccess(CHILD), defaultTarget: 'global' }]])
    const store = attached(table)
    table.updateFailure = new Error('update refused')
    await expect(
      store.setDefaultTarget('child', { kind: 'workspace', workspace: 'repo' }),
    ).rejects.toThrow('update refused')
    expect(store.get('child')).toEqual({ ...CHILD, defaultTarget: { kind: 'global' } })
    expect(recordOf(table, 'child')).toMatchObject({ defaultTarget: 'global' })
  })

  it('keeps the record when the delete fails', async () => {
    const table = new TestTable()
    const store = attached(table)
    await store.registerManaged('child', CHILD)
    table.deleteFailure = new Error('delete refused')
    await expect(store.remove('child')).rejects.toThrow('delete refused')
    expect(store.get('child')).toEqual(CHILD)
    expect(table.records.has('child')).toBe(true)
  })

  it('shows a write that commits after a reattach', async () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const store = attached(table)
    const gate = Promise.withResolvers<void>()
    table.updateGate = gate.promise
    const pending = store.setDefaultTarget('child', { kind: 'global' })
    store.detach()
    store.attach(table)
    // Not committed yet, so the reattached store serves the stored policy.
    expect(store.get('child')).toEqual(CHILD)
    gate.resolve()
    await pending
    // No snapshot exists to go stale: the committed row is what is read.
    expect(store.get('child')).toMatchObject({ defaultTarget: { kind: 'global' } })
  })

  it('denies a managed read the medium can no longer serve', () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const store = attached(table)
    store.registerRoot('child')
    expect(store.get('child')).toEqual(CHILD)
    table.closed = true
    // Not the root record: a read failure may never widen a managed Session.
    expect(store.get('child')).toBeUndefined()
    table.closed = false
    expect(store.get('child')).toEqual(CHILD)
  })

  it('denies a row it cannot decode instead of falling back to a root', () => {
    const table = new TestTable()
    const store = attached(table)
    store.registerRoot('child')
    table.records.set('child', { permissions: { allow: 'nope' } })
    expect(store.get('child')).toBeUndefined()
    table.records.delete('child')
    expect(store.get('child')).toEqual({ permissions: { deny: [] } })
  })

  it('fails closed on a missing managed row', async () => {
    const store = attached(new TestTable())
    expect(store.get('ghost')).toBeUndefined()
    expect(() => requireAgentAccess(store.get('ghost'), 'ghost')).toThrowError(/no target policy/)
    const failure = await rejection(store.setDefaultTarget('ghost', { kind: 'global' }))
    expect(failure).toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })
  })

  it('registers a root in memory only, default included', async () => {
    const table = new TestTable()
    const store = attached(table)
    store.registerRoot('root')
    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
    await store.setDefaultTarget('root', { kind: 'node', node: 'lab' })
    expect(store.get('root')).toEqual({
      permissions: { deny: [] },
      defaultTarget: { kind: 'node', node: 'lab' },
    })
    // The requirement that persists child Sessions is about managed rows.
    expect(table.writes).toEqual([])
    expect(attached(table).get('root')).toBeUndefined()
  })

  it('keeps a root default when the same Agent is attached twice', async () => {
    const store = attached(new TestTable())
    store.registerRoot('root')
    await store.setDefaultTarget('root', { kind: 'global' })
    store.registerRoot('root')
    expect(store.get('root')).toMatchObject({ defaultTarget: { kind: 'global' } })
  })

  it('cleans up a failed creation without a visible row', async () => {
    const table = new TestTable()
    const store = attached(table)
    await store.registerManaged('child', CHILD)
    expect(table.records.has('child')).toBe(true)
    // P9 awaits this in its creation-failure path.
    await store.remove('child')
    expect(table.records.has('child')).toBe(false)
    expect(store.get('child')).toBeUndefined()
    // Removing an already absent row is not an error.
    await store.remove('child')
  })

  it('never deletes a durable row when a root is released', async () => {
    const table = new TestTable()
    const store = attached(table)
    await store.registerManaged('child', CHILD)
    store.registerRoot('child')
    // A managed row owns the id: the in-memory root must not widen it.
    expect(store.get('child')).toEqual(CHILD)
    expect(store.releaseRoot('child')).toBe(true)
    expect(store.get('child')).toEqual(CHILD)
    expect(table.records.has('child')).toBe(true)
    expect(store.releaseRoot('child')).toBe(false)
  })

  it('works without a medium for roots and refuses every managed write', async () => {
    const store = new DurableAgentAccessStore()
    expect(store.attached).toBe(false)
    store.registerRoot('root')
    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
    await store.setDefaultTarget('root', { kind: 'global' })
    expect(store.get('root')).toMatchObject({ defaultTarget: { kind: 'global' } })

    const register = await rejection(store.registerManaged('child', CHILD))
    expect(register).toMatchObject({ code: 'upstream_error' })
    expect(register).toHaveProperty(
      'message',
      expect.stringContaining(AGENT_ACCESS_REASON_STORAGE_UNAVAILABLE),
    )
    expect(store.get('child')).toBeUndefined()

    expect(await rejection(store.remove('child'))).toMatchObject({ code: 'upstream_error' })
    expect(await rejection(store.setDefaultTarget('ghost', { kind: 'global' }))).toMatchObject({
      code: 'target_denied',
    })
  })

  it('answers no managed access while detached and reads rows again after attach', () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const store = attached(table)
    expect(store.get('child')).toEqual(CHILD)
    store.detach()
    expect(store.attached).toBe(false)
    expect(store.get('child')).toBeUndefined()
    // A write another store made while this one was detached is visible at once.
    table.records.set('child', { ...encodeAccess(CHILD), defaultTarget: 'global' })
    store.attach(table)
    expect(store.get('child')).toMatchObject({ defaultTarget: { kind: 'global' } })
  })

  it('refuses an unreadable stored record instead of half an index', () => {
    const table = new TestTable([
      ['good', encodeAccess(CHILD)],
      ['bad', { permissions: { deny: ['nonsense'] } }],
    ])
    const store = new DurableAgentAccessStore()
    expect(() => store.attach(table)).toThrowError(/refusing to read/)
    expect(store.attached).toBe(false)
    expect(store.get('good')).toBeUndefined()
  })

  it('drops the old table when a replacement fails validation', () => {
    const store = attached(new TestTable([['child', encodeAccess(CHILD)]]))
    const corrupt = new TestTable([['bad', { permissions: { deny: ['not-a-target'] } }]])

    expect(() => store.attach(corrupt)).toThrowError(/refusing to read/)
    expect(store.attached).toBe(false)
    expect(store.get('child')).toBeUndefined()
  })
})

describe('agent access storage seam', () => {
  it('opens the contracted domain, attaches it, and detaches before closing', async () => {
    const facility = new FakeFacility({
      [AGENT_ACCESS_TABLE]: new TestTable([['child', encodeAccess(CHILD)]]),
    })
    const store = new DurableAgentAccessStore()
    const storage = await attachAgentAccessStorage(contextOf(facility), store)
    expect(facility.specs).toEqual([
      { name: AGENT_ACCESS_DOMAIN, version: 1, layout: 'single', tables: [AGENT_ACCESS_TABLE] },
    ])
    expect(AGENT_ACCESS_SPEC.version).toBe(1)
    expect(store.get('child')).toEqual(CHILD)

    await storage?.close()
    await storage?.close()
    // Closing forgets managed access first, and the last lease closes the domain
    // before the close resolves.
    expect(store.get('child')).toBeUndefined()
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`, `close:${AGENT_ACCESS_DOMAIN}`])
  })

  it('fails closed when another owner already opened the domain', async () => {
    const facility = new FakeFacility()
    facility.pretendOpen(AGENT_ACCESS_DOMAIN)
    const store = new DurableAgentAccessStore()
    const failure = await attachAgentAccessStorage(contextOf(facility), store).catch(
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'upstream_error' })
    expect(failure).toHaveProperty('message', expect.stringMatching(/did not open/))
    // Never adopted, so nothing was opened and nothing is closed.
    expect(facility.events).toEqual([])
    expect(store.attached).toBe(false)
  })

  it('shares one gated open between concurrent attach calls', async () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const facility = new FakeFacility({ [AGENT_ACCESS_TABLE]: table })
    const gate = Promise.withResolvers<void>()
    facility.openGate = gate.promise
    const first = new DurableAgentAccessStore()
    const second = new DurableAgentAccessStore()
    const firstAttach = attachAgentAccessStorage(contextOf(facility), first)
    const secondAttach = attachAgentAccessStorage(contextOf(facility), second)
    expect(first.attached).toBe(false)
    expect(second.attached).toBe(false)

    gate.resolve()
    const [firstStorage, secondStorage] = await Promise.all([firstAttach, secondAttach])
    // One open, one domain: the second caller awaited the first's open instead
    // of racing it into `already-open`.
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`])
    expect(first.get('child')).toEqual(CHILD)
    expect(second.get('child')).toEqual(CHILD)

    // The first release keeps the domain open, and the last one is awaited until
    // the domain is actually closed.
    await firstStorage?.close()
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`])
    const closeGate = Promise.withResolvers<void>()
    facility.closeGate = closeGate.promise
    let secondClosed = false
    const closing = secondStorage?.close().then(() => {
      secondClosed = true
    })
    await Promise.resolve()
    expect(secondClosed).toBe(false)
    closeGate.resolve()
    await closing
    expect(secondClosed).toBe(true)
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`, `close:${AGENT_ACCESS_DOMAIN}`])
  })

  it('opens a fresh domain only after a gated close finishes', async () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const facility = new FakeFacility({ [AGENT_ACCESS_TABLE]: table })
    const first = new DurableAgentAccessStore()
    const second = new DurableAgentAccessStore()
    const firstStorage = await attachAgentAccessStorage(contextOf(facility), first)

    const closeGate = Promise.withResolvers<void>()
    facility.closeGate = closeGate.promise
    const releasing = firstStorage?.close()
    const acquiring = attachAgentAccessStorage(contextOf(facility), second)
    await Promise.resolve()
    // The name is still held by the closing domain: no fresh open yet.
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`])

    closeGate.resolve()
    await releasing
    const secondStorage = await acquiring
    expect(facility.events).toEqual([
      `open:${AGENT_ACCESS_DOMAIN}`,
      `close:${AGENT_ACCESS_DOMAIN}`,
      `open:${AGENT_ACCESS_DOMAIN}`,
    ])
    expect(first.get('child')).toBeUndefined()
    expect(second.get('child')).toEqual(CHILD)
    await secondStorage?.close()
  })

  it('rechecks a settled open after the last lease starts closing', async () => {
    const table = new TestTable([['child', encodeAccess(CHILD)]])
    const facility = new FakeFacility({ [AGENT_ACCESS_TABLE]: table })
    const first = new DurableAgentAccessStore()
    const second = new DurableAgentAccessStore()
    const firstStorage = await attachAgentAccessStorage(contextOf(facility), first)

    // `opening` is already settled, so this acquire has queued its continuation
    // but has not leased the domain yet. The last release wins that microtask
    // race and starts closing the incarnation the acquire was waiting for.
    const acquiring = attachAgentAccessStorage(contextOf(facility), second)
    const releasing = firstStorage?.close()
    await releasing
    const secondStorage = await acquiring

    expect(facility.events).toEqual([
      `open:${AGENT_ACCESS_DOMAIN}`,
      `close:${AGENT_ACCESS_DOMAIN}`,
      `open:${AGENT_ACCESS_DOMAIN}`,
    ])
    expect(second.get('child')).toEqual(CHILD)
    await secondStorage?.close()
  })

  it('reports no storage when the deployment mounts no facility', async () => {
    const store = new DurableAgentAccessStore()
    expect(await attachAgentAccessStorage(undefined, store)).toBeUndefined()
    expect(await attachAgentAccessStorage({}, store)).toBeUndefined()
    expect(await attachAgentAccessStorage({ get: () => undefined }, store)).toBeUndefined()
    expect(store.attached).toBe(false)
  })

  it('fails loud, and retries from scratch after a failed open', async () => {
    const facility = new FakeFacility()
    const store = new DurableAgentAccessStore()
    expect(
      await attachAgentAccessStorage({ get: () => ({}) }, store).catch((e: unknown) => e),
    ).toMatchObject({ code: 'upstream_error' })
    expect(store.attached).toBe(false)

    facility.openFailure = new Error('backend unavailable')
    await expect(attachAgentAccessStorage(contextOf(facility), store)).rejects.toThrow(
      'backend unavailable',
    )
    expect(store.attached).toBe(false)

    // The failed open left no coordinator entry behind, so the retry opens again.
    facility.openFailure = undefined
    facility.tables.set(AGENT_ACCESS_TABLE, new TestTable([['child', encodeAccess(CHILD)]]))
    const storage = await attachAgentAccessStorage(contextOf(facility), store)
    expect(store.get('child')).toEqual(CHILD)
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`, `open:${AGENT_ACCESS_DOMAIN}`])
    await storage?.close()
  })

  it('releases the lease when an opened table holds an unreadable record', async () => {
    const facility = new FakeFacility({
      [AGENT_ACCESS_TABLE]: new TestTable([['bad', { permissions: { allow: 'nope' } }]]),
    })
    const store = new DurableAgentAccessStore()
    const failure = await attachAgentAccessStorage(contextOf(facility), store).catch(
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'upstream_error' })
    expect(store.attached).toBe(false)
    // The lease went back and took the domain with it.
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`, `close:${AGENT_ACCESS_DOMAIN}`])
  })

  it('refuses a domain that declares no agents table', async () => {
    const facility = new FakeFacility()
    facility.omitTable = true
    const store = new DurableAgentAccessStore()
    const failure = await attachAgentAccessStorage(contextOf(facility), store).catch(
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'upstream_error' })
    expect(store.attached).toBe(false)
    expect(facility.events).toEqual([`open:${AGENT_ACCESS_DOMAIN}`, `close:${AGENT_ACCESS_DOMAIN}`])
  })
})
