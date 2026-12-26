import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, assert, describe, expect, it, vi } from 'vitest'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { compose, createMemoryService } from '#legendlore/factory'
import { FactProvider } from '#legendlore/facts/provider'
import { Ledger } from '#legendlore/ledger/ledger'

import type {
  MemoryItem,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from '#legendlore/common/memory'
import type {
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceVersion,
} from '#legendlore/common/remote'
import type { LegendContext, RemoteMemory } from '#legendlore/common/types'

const OPTIONS = { name: 'fixture', namespace: 'fixture-store', fallback: true }

interface RetainCall {
  source: SourceVersion
  text: string
  operationId: string
  tag: string
}

type RemoteCall =
  | { method: 'recall'; detail: { tag: string; query: string | undefined; limit: number } }
  | { method: 'retain'; detail: Omit<RetainCall, 'text'> }
  | { method: 'status' | 'deleteSource'; detail: SourceVersion }
  | { method: 'edit'; detail: { item: RemoteReference; text: string } }
  | { method: 'forget' | 'isForgotten' | 'deleteRecord'; detail: RemoteReference }

type RemoteMethod = RemoteCall['method']

class FakeRemote implements RemoteMemory {
  readonly calls: RemoteCall[] = []
  readonly retains: RetainCall[] = []
  readonly statuses: { source: SourceVersion; operationId?: string }[] = []
  records: RemoteRecord[] = []
  readonly forgotten = new Set<string>()
  retainGate: Promise<void> | undefined
  editGate: Promise<void> | undefined
  forgetGate: Promise<void> | undefined
  retainEntered = 0
  editEntered = 0
  onEdit: (() => void | Promise<void>) | undefined
  errors: Partial<Record<RemoteMethod, unknown>> = {}
  statusValue:
    | 'processing'
    | 'ready'
    | 'no_facts'
    | 'failed'
    | 'unknown'
    | (() => 'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown') = 'ready'

  #fail(method: RemoteMethod): void {
    const error = this.errors[method]
    if (error !== undefined) throw error
  }

  async recall(
    scope: RemoteScope,
    query: string | undefined,
    limit: number,
    accept?: (record: RemoteRecord) => boolean,
  ): Promise<RemoteRecord[]> {
    scope.signal.throwIfAborted()
    scope.check()
    this.calls.push({ method: 'recall', detail: { tag: scope.key, query, limit } })
    this.#fail('recall')
    const eligible = accept === undefined ? this.records : this.records.filter(accept)
    return eligible.slice(0, limit)
  }

  async retain(
    scope: RemoteScope,
    source: SourceVersion,
    text: string,
    operationId: string,
  ): Promise<{ operationId: string }> {
    this.retainEntered += 1
    if (this.retainGate !== undefined) await this.retainGate
    scope.signal.throwIfAborted()
    await scope.verify()
    scope.check()
    scope.beforeWrite?.()
    this.calls.push({ method: 'retain', detail: { tag: scope.key, source, operationId } })
    this.retains.push({ source, text, operationId, tag: scope.key })
    this.#fail('retain')
    return { operationId }
  }

  async status(
    scope: RemoteScope,
    source: SourceVersion,
    operationId?: string,
  ): Promise<'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown'> {
    scope.check()
    this.calls.push({ method: 'status', detail: source })
    this.statuses.push({ source, operationId })
    this.#fail('status')
    return typeof this.statusValue === 'function' ? this.statusValue() : this.statusValue
  }

  async edit(scope: RemoteScope, item: RemoteReference, text: string): Promise<void> {
    this.editEntered += 1
    if (this.editGate !== undefined) await this.editGate
    scope.signal.throwIfAborted()
    await scope.verify()
    scope.check()
    scope.beforeWrite?.()
    this.calls.push({ method: 'edit', detail: { item, text } })
    this.#fail('edit')
    if (this.onEdit !== undefined) await this.onEdit()
  }

  async forget(scope: RemoteScope, item: RemoteReference): Promise<void> {
    if (this.forgetGate !== undefined) await this.forgetGate
    scope.signal.throwIfAborted()
    await scope.verify()
    scope.check()
    scope.beforeWrite?.()
    this.calls.push({ method: 'forget', detail: item })
    this.#fail('forget')
  }

  async isForgotten(scope: RemoteScope, item: RemoteReference): Promise<boolean> {
    scope.signal.throwIfAborted()
    scope.check()
    this.calls.push({ method: 'isForgotten', detail: item })
    this.#fail('isForgotten')
    return this.forgotten.has(`${item.id}@${item.revision}`)
  }

  async deleteRecord(scope: RemoteScope, item: RemoteReference): Promise<void> {
    scope.signal.throwIfAborted()
    scope.check()
    this.calls.push({ method: 'deleteRecord', detail: item })
    this.#fail('deleteRecord')
  }

  async deleteSource(scope: RemoteScope, source: SourceVersion): Promise<void> {
    scope.signal.throwIfAborted()
    await scope.verify()
    scope.check()
    scope.beforeWrite?.()
    this.calls.push({ method: 'deleteSource', detail: source })
    this.#fail('deleteSource')
  }
}

const directories: string[] = []
const stores: MemoryService[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'legend-store-'))
  directories.push(directory)
  return directory
}

function open(directory: string, options = OPTIONS, remote?: RemoteMemory): MemoryService {
  const store = remote
    ? compose(new FactProvider(new Ledger(directory, { ...options, client: remote })))
    : createMemoryService(directory)
  stores.push(store)
  return store
}

function context(overrides: Partial<LegendContext> = {}): LegendContext {
  return {
    space: 'project:sample',
    binding: 'binding-a',
    canWrite: true,
    signal: new AbortController().signal,
    check: () => {},
    verify: async () => {},
    ...overrides,
  }
}

function fact(
  id: string,
  revision: string,
  source: SourceVersion,
  text = 'fact text',
  time = '2026-01-01T00:00:00.000Z',
): RemoteRecord {
  return { id, revision, kind: 'fact', text, time, sources: [source] }
}

function observation(
  id: string,
  revision: string,
  sources: SourceVersion[],
  text = 'observation text',
  time = '2026-01-02T00:00:00.000Z',
  proof?: { id: string; revision: string }[],
): RemoteRecord {
  return {
    id,
    revision,
    kind: 'observation',
    text,
    time,
    sources,
    ...(proof === undefined ? {} : { proof }),
  }
}

function assertCredential(result: MemoryResult): asserts result is MemoryResult & SourceVersion {
  assert(result.id && result.revision, 'expected a memory credential')
}

function recalledItem({ items }: MemoryResult, id?: string): MemoryItem {
  const item = id === undefined ? items?.[0] : items?.find((entry) => entry.id === id)
  assert.isDefined(item, 'expected a recalled memory item')
  return item
}

function sortedItemKeys(
  items: readonly MemoryItem[] | undefined,
  key: (item: MemoryItem) => string = (item) => item.id,
): string[] | undefined {
  const keys = items?.map(key)
  // oxlint-disable-next-line unicorn/no-array-sort -- The projected keys are a fresh array.
  return keys?.sort()
}

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each turn lets scheduled memory work advance.
    await Promise.resolve()
  }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return
    // oxlint-disable-next-line no-await-in-loop -- Recheck only after pending microtasks can run.
    await Promise.resolve()
  }
  throw new Error('condition was not reached')
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    assert.instanceOf(error, MemoryError)
    expect(error.code).toBe(code)
    return
  }
  throw new Error(`expected MemoryError ${code}`)
}

function databaseFile(directory: string): string {
  const file = readdirSync(directory).find((name) => name.endsWith('.sqlite'))
  assert.isDefined(file, 'expected a LegendLore database')
  return join(directory, file)
}

function allFileText(directory: string): string {
  return readdirSync(directory)
    .map((name) => readFileSync(join(directory, name)).toString('latin1'))
    .join('\n')
}

describe('local LegendLore', () => {
  it('retains, searches Chinese/English/identifiers, ranks phrase and recency, and persists across reopen', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context()
    const first = await store.execute(ctx, {
      action: 'retain',
      text: '使用 pnpm 构建项目，构建缓存位于 dist',
    })
    const second = await store.execute(ctx, {
      action: 'retain',
      text: 'memory_store uses result_unavailable code',
    })
    const third = await store.execute(ctx, { action: 'retain', text: '构建 缓存 说明文档' })
    expect(first.revision).toBeDefined()
    expect(second.id).not.toBe(first.id)
    expect(third.id).not.toBe(first.id)

    const chinese = await store.execute(ctx, { action: 'recall', query: '构建' })
    expect(chinese.source).toBe('local')
    expect(chinese.items?.length).toBeGreaterThanOrEqual(2)

    const identifier = await store.execute(ctx, { action: 'recall', query: 'result_unavailable' })
    expect(identifier.items?.map((item) => item.id)).toEqual([second.id])

    const english = await store.execute(ctx, { action: 'recall', query: 'memory' })
    expect(english.items?.map((item) => item.id)).toEqual([second.id])

    const phrase = await store.execute(ctx, { action: 'recall', query: '构建缓存' })
    expect(phrase.items?.[0]?.id).toBe(first.id)

    const none = await store.execute(ctx, { action: 'recall', query: 'zzzz-unrelated' })
    expect(none.items).toEqual([])

    const recent = await store.execute(ctx, { action: 'recall', limit: 2 })
    expect(recent.items?.length).toBe(2)
    expect(recent.items?.map((item) => item.id)).toHaveLength(2)

    store.close()
    const reopened = createMemoryService(directory, { provider: 'local' })
    stores.push(reopened)
    const persisted = await reopened.execute(ctx, { action: 'recall', query: '构建' })
    expect(persisted.items?.map((item) => item.id)).toContain(first.id)
    expect(await reopened.execute(ctx, { action: 'recall', query: 'zzzz' })).toMatchObject({
      items: [],
    })
  })

  it('applies English word boundaries, drops stopwords and segments Chinese task queries', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context()
    await store.execute(ctx, {
      action: 'retain',
      text: 'this is about rebuilding the cache',
    })
    const identifier = await store.execute(ctx, { action: 'retain', text: 'build_cache is ready' })
    const chinese = await store.execute(ctx, { action: 'retain', text: '构建 缓存 说明' })

    expect(
      (await store.execute(ctx, { action: 'recall', query: 'build' })).items?.map((i) => i.id),
    ).toEqual([identifier.id])
    expect((await store.execute(ctx, { action: 'recall', query: 'is' })).items).toEqual([])
    expect((await store.execute(ctx, { action: 'recall', query: 'the' })).items).toEqual([])
    const segmented = await store.execute(ctx, { action: 'recall', query: '帮我检查构建缓存' })
    expect(segmented.items?.map((item) => item.id)).toEqual([chinese.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'build_cache' })).items?.[0]?.id,
    ).toBe(identifier.id)
  })

  it('rejects stale revisions, cross-space access, empty text and bad limits without side effects', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context()
    const other = context({ space: 'project:other' })
    const saved = await store.execute(ctx, { action: 'retain', text: 'v1' })
    assertCredential(saved)
    const { id, revision } = saved

    const edited = await store.execute(ctx, {
      action: 'memory_edit',
      id,
      revision,
      text: 'v2',
    })
    expect(edited.revision).not.toBe(revision)
    await expectCode(
      store.execute(ctx, { action: 'memory_edit', id, revision, text: 'stale' }),
      'precondition_failed',
    )
    assert.isDefined(edited.revision, 'expected an edited revision')
    await expectCode(
      store.execute(other, { action: 'forget', id, revision: edited.revision }),
      'gone',
    )
    await expectCode(store.execute(other, { action: 'retain', text: '' }), 'scope_invalid')
    await expectCode(store.execute(ctx, { action: 'recall', query: '   ' }), 'scope_invalid')
    await expectCode(store.execute(ctx, { action: 'recall', limit: 0 }), 'scope_invalid')
    await expectCode(store.execute(ctx, { action: 'recall', limit: 101 }), 'scope_invalid')
    const current = await store.execute(ctx, { action: 'recall', query: 'v2' })
    expect(current.items?.map((item) => item.id)).toEqual([id])
    const otherItems = await store.execute(other, { action: 'recall' })
    expect(otherItems.items).toEqual([])
  })

  it('forget hides records, delete clears content, and current() tracks delivery validity', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context()
    const one = await store.execute(ctx, { action: 'retain', text: 'forget me' })
    const two = await store.execute(ctx, { action: 'retain', text: 'delete me' })
    assertCredential(one)
    assertCredential(two)
    const recalled = await store.execute(ctx, { action: 'recall' })
    assert.isDefined(recalled.items)
    expect(recalled.items.every((item) => store.current(ctx.space, item))).toBe(true)
    const oneItem = recalledItem(recalled, one.id)
    const twoItem = recalledItem(recalled, two.id)

    const generation = store.generation
    await store.execute(ctx, { action: 'forget', id: one.id, revision: one.revision })
    expect(store.generation).toBeGreaterThan(generation)
    expect(store.current(ctx.space, oneItem)).toBe(false)
    expect(store.current(ctx.space, twoItem)).toBe(true)
    expect((await store.execute(ctx, { action: 'recall' })).items?.map((i) => i.id)).toEqual([
      two.id,
    ])

    const request: MemoryRequest = {
      action: 'memory_delete',
      id: two.id,
      revision: two.revision,
      scope: 'record',
    }
    await store.execute(ctx, request)
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([])
    await expectCode(store.execute(ctx, request), 'gone')
    const db = new DatabaseSync(join(directory, 'legend-local.sqlite'))
    try {
      expect(db.prepare('SELECT text FROM records WHERE id = ?').get(two.id)?.text).toBe('')
    } finally {
      db.close()
    }
  })

  it('requires canWrite for every mutation and still allows verified reads', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const root = context()
    const saved = await store.execute(root, { action: 'retain', text: 'root content' })
    assertCredential(saved)
    const { id, revision } = saved
    const readOnly = context({ canWrite: false })
    expect((await store.execute(readOnly, { action: 'recall', query: 'root' })).items?.length).toBe(
      1,
    )
    const requests: MemoryRequest[] = [
      { action: 'retain', text: 'child write' },
      { action: 'memory_edit', id, revision, text: 'x' },
      { action: 'forget', id, revision },
      { action: 'memory_delete', id, revision, scope: 'record' },
    ]
    for (const request of requests) {
      // oxlint-disable-next-line no-await-in-loop -- Settle each denial before the next mutation.
      await expectCode(store.execute(readOnly, request), 'target_denied')
    }
    expect((await store.execute(root, { action: 'recall' })).items?.length).toBe(1)
  })

  it('serializes concurrent writers on one file and isolates separate roots by space', async () => {
    const directory = tempDirectory()
    const one = open(directory)
    const two = open(directory)
    const a = context({ space: 'ws:a' })
    const b = context({ space: 'ws:b' })
    await Promise.all([
      one.execute(a, { action: 'retain', text: 'alpha one' }),
      two.execute(a, { action: 'retain', text: 'alpha two' }),
      one.execute(b, { action: 'retain', text: 'beta one' }),
    ])
    expect((await one.execute(a, { action: 'recall' })).items?.length).toBe(2)
    expect((await two.execute(b, { action: 'recall' })).items?.length).toBe(1)
    expect((await two.execute(a, { action: 'recall', query: 'beta' })).items).toEqual([])

    const saved = recalledItem(await one.execute(a, { action: 'recall', query: 'alpha one' }))
    const results = await Promise.allSettled([
      one.execute(a, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'edit one',
      }),
      two.execute(a, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'edit two',
      }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
  })

  it('marks only other-environment records as different and never leaks node ids', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    await store.execute(context({ canWrite: true, nodeId: 'node-a' }), {
      action: 'retain',
      text: 'machine fact',
    })
    const same = await store.execute(context({ canWrite: false, nodeId: 'node-a' }), {
      action: 'recall',
    })
    expect(same.items?.[0]?.differentEnvironment).toBeUndefined()
    const other = await store.execute(context({ canWrite: false, nodeId: 'node-b' }), {
      action: 'recall',
    })
    expect(other.items?.[0]?.differentEnvironment).toBe(true)
    expect(JSON.stringify(other)).not.toContain('node-a')
    expect(JSON.stringify(other)).not.toContain('node-b')
  })
})

describe('dual LegendLore with fact extraction', () => {
  it('saves locally before submitting, accepts receipts, and returns only smart results when healthy', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'original body' })
    expect(saved.status).toBe('accepted')
    expect(remote.retains).toHaveLength(1)
    const call = remote.retains[0]
    expect(saved.id).toBe(call?.source.id)
    expect(saved.revision).toBe(call?.source.revision)
    expect(call?.text).toBe('original body')
    expect(call?.source.revision).toBe(saved.revision)
    expect(call?.tag).toMatch(/^lore-[0-9a-f]{32}-[0-9a-f]{16}$/)
    expect(call?.tag).not.toContain('project')

    // Healthy recall returns only remote facts, never the local original.
    remote.records = [fact('fact-1', 'r1', call?.source, 'smart fact')]
    const healthy = await store.execute(ctx, { action: 'recall', query: 'smart' })
    expect(healthy.source).toBe('fixture')
    expect(healthy.items?.map((item) => item.id)).toEqual(['fact-1'])
    expect(healthy.items?.[0]?.sourceId).toBe(saved.id)
    expect(healthy.items?.[0]?.sourceRevision).toBe(saved.revision)

    // Zero remote hits do not fall back to local text.
    remote.records = []
    const zero = await store.execute(ctx, { action: 'recall', query: 'original' })
    expect(zero).toEqual({ source: 'fixture', items: [] })

    // Availability failure falls back to eligible local originals and says so.
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const fallback = await store.execute(ctx, { action: 'recall', query: 'original' })
    expect(fallback.source).toBe('fallback')
    expect(fallback.items?.[0]?.text).toBe('original body')
    expect(fallback.items?.[0]?.sourceId).toBe(saved.id)
    expect(fallback.items?.[0]?.sourceRevision).toBe(saved.revision)

    // Contract, rejected and cancellation errors never fall back.
    for (const kind of ['contract', 'rejected', 'not_found', 'conflict'] as const) {
      remote.errors.recall = new ProviderError(kind, kind)
      // oxlint-disable-next-line no-await-in-loop -- Finish each recall before changing its fault.
      await expectCode(
        store.execute(ctx, { action: 'recall' }),
        kind === 'not_found'
          ? 'gone'
          : kind === 'conflict'
            ? 'precondition_failed'
            : 'upstream_error',
      )
    }
    const controller = new AbortController()
    controller.abort()
    remote.errors.recall = undefined
    await expectCode(
      store.execute(context({ signal: controller.signal }), { action: 'recall' }),
      'cancelled',
    )
  })

  it('does not release a local original when the binding is revoked during a failed recall', async () => {
    const remote = new FakeRemote()
    const store = open(tempDirectory(), OPTIONS, remote)
    await store.execute(context(), { action: 'retain', text: 'restricted original' })
    let authorized = true
    const reader = context({
      canWrite: false,
      verify: async () => {
        if (!authorized) throw new MemoryError('target_denied', 'binding revoked')
      },
    })
    remote.recall = async () => {
      authorized = false
      throw new ProviderError('unavailable', 'offline')
    }
    await expectCode(store.execute(reader, { action: 'recall' }), 'target_denied')
  })

  it('keeps definite-unsent dual writes pending, retries only with current binding and root, and never resubmits unknown outcomes', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const root = context({ binding: 'binding-a' })
    remote.errors.retain = new ProviderError('unavailable', 'offline')
    const first = await store.execute(root, { action: 'retain', text: 'pending text' })
    expect(first.status).toBe('pending_sync')
    expect(first.id).toBeDefined()
    expect(remote.retains).toHaveLength(1)
    const operationId = remote.retains[0]?.operationId
    const sourceId = remote.retains[0]?.source.id

    // Child recall and a different binding never replay the outbox.
    await store.execute(context({ canWrite: false }), { action: 'recall' })
    expect(remote.retains).toHaveLength(1)
    now += 10_000
    await store.execute(context({ binding: 'binding-b' }), { action: 'recall' })
    expect(remote.retains).toHaveLength(1)
    // A later authorized root call replays the same source/operation id.
    remote.errors.retain = undefined
    remote.records = []
    await store.execute(root, { action: 'recall' })
    await until(() => remote.retains.length === 2)
    expect(remote.retains[1]?.operationId).toBe(operationId)
    expect(remote.retains[1]?.source.id).toBe(sourceId)

    // Accepted requests are not submitted again.
    now += 120_000
    await store.execute(root, { action: 'recall' })
    expect(remote.retains).toHaveLength(2)

    // Unknown outcomes are reconciled by status, never resubmitted.
    remote.errors.retain = new ProviderError('unknown', 'response lost')
    remote.statusValue = 'processing'
    const unknown = await store.execute(root, { action: 'retain', text: 'unknown text' })
    expect(unknown.status).toBe('pending_verify')
    expect(remote.retains).toHaveLength(3)
    remote.errors.retain = undefined
    const lostOperation = remote.retains[2]?.operationId
    await store.execute(root, { action: 'recall' })
    await until(() => remote.statuses.some((entry) => entry.operationId === lostOperation))
    expect(remote.retains).toHaveLength(3)
  })

  it('quarantines observations and fallback originals when a remote fact mutates', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'old raw fact' })
    const source = remote.retains[0]?.source
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const localBefore = recalledItem(
      await store.execute(ctx, { action: 'recall', query: 'old raw' }),
    )
    remote.errors.recall = undefined
    remote.records = [
      fact('fact-1', 'f1', source, 'fact content'),
      fact('fact-2', 'g1', source, 'sibling fact'),
      observation('obs-1', 'o1', [source], 'observation from source', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
      observation('obs-sibling', 's1', [source], 'observation from sibling fact', undefined, [
        { id: 'fact-2', revision: 'g1' },
      ]),
    ]
    const recalled = await store.execute(ctx, { action: 'recall' })
    const factItem = recalledItem(recalled, 'fact-1')
    const obsItem = recalledItem(recalled, 'obs-1')
    const siblingItem = recalledItem(recalled, 'obs-sibling')
    expect(factItem.sourceId).toBe(source.id)
    expect(factItem.sourceRevision).toBe(source.revision)
    expect(obsItem.actions).not.toContain('memory_edit')
    expect(store.current(ctx.space, factItem)).toBe(true)
    expect(store.current(ctx.space, obsItem)).toBe(true)

    // Observations cannot be edited directly.
    await expectCode(
      store.execute(ctx, {
        action: 'memory_edit',
        id: 'obs-1',
        revision: 'o1',
        text: 'nope',
      }),
      'precondition_failed',
    )
    expect(remote.calls.some((call) => call.method === 'edit')).toBe(false)

    await store.execute(ctx, {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'corrected fact',
    })
    expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
    const editCall = remote.calls.find((call) => call.method === 'edit')?.detail
    assert.isDefined(editCall)
    expect(editCall.item.id).toBe('fact-1')
    expect(editCall.item.kind).toBe('fact')
    expect('text' in editCall.item).toBe(false)
    expect(editCall.text).toBe('corrected fact')

    expect(store.current(ctx.space, factItem)).toBe(false)
    expect(store.current(ctx.space, obsItem)).toBe(false)
    expect(store.current(ctx.space, siblingItem)).toBe(true)
    // Old observation revision from a stale provider answer stays blocked.
    remote.records = [
      fact('fact-1', 'f2', source, 'corrected fact'),
      fact('fact-2', 'g1', source, 'sibling fact'),
      observation('obs-1', 'o1', [source], 'stale observation', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
      observation('obs-1', 'o2', [source], 'fresh observation', undefined, [
        { id: 'fact-1', revision: 'f2' },
      ]),
      observation('obs-sibling', 's1', [source], 'observation from sibling fact', undefined, [
        { id: 'fact-2', revision: 'g1' },
      ]),
    ]
    const after = await store.execute(ctx, { action: 'recall' })
    expect(sortedItemKeys(after.items, ({ id, revision }) => `${id}@${revision}`)).toEqual([
      'fact-1@f2',
      'fact-2@g1',
      'obs-1@o2',
      'obs-sibling@s1',
    ])

    // The old local original no longer serves as fallback or pending replay.
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const fallback = await store.execute(ctx, { action: 'recall', query: 'old raw' })
    expect(fallback.source).toBe('fallback')
    expect(fallback.items).toEqual([])
    expect(store.current(ctx.space, localBefore)).toBe(false)
    void saved
  })

  it('quarantines unsupported hard fact deletion locally and reports the provider limitation', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    remote.errors.deleteRecord = new ProviderError('rejected', 'DELETE is not supported')
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw' })
    const source = remote.retains[0]?.source
    remote.records = [
      fact('fact-1', 'f1', source, 'to delete'),
      fact('fact-2', 'g1', source, 'unrelated fact'),
      observation('obs-1', 'o1', [source], 'derived observation', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
      observation('obs-keep', 'k1', [source], 'unrelated observation', undefined, [
        { id: 'fact-2', revision: 'g1' },
      ]),
    ]
    await store.execute(ctx, { action: 'recall' })
    const result = await store.execute(ctx, {
      action: 'memory_delete',
      id: 'fact-1',
      revision: 'f1',
      scope: 'record',
    })
    expect(result.status).toBe('partial')
    expect(result.note).toContain("scope:'source'")
    expect(remote.calls.filter((call) => call.method === 'deleteRecord')).toHaveLength(1)
    expect(remote.calls.filter((call) => call.method === 'deleteSource')).toHaveLength(0)
    const after = await store.execute(ctx, { action: 'recall' })
    expect(sortedItemKeys(after.items)).toEqual(['fact-2', 'obs-keep'])
  })

  it('serializes competing edits of the same remote fact revision', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'version one')]
    await store.execute(ctx, { action: 'recall' })
    const gate = Promise.withResolvers<void>()
    remote.editGate = gate.promise
    const first = store.execute(ctx, {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'first',
    })
    const second = store.execute(ctx, {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'second',
    })
    await settleMicrotasks()
    await expectCode(second, 'precondition_failed')
    gate.resolve()
    await first
    expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
  })

  it('reclaims an expired preflight edit after reopening and fences the old worker', async () => {
    let now = 4_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'original')]
    await store.execute(ctx, { action: 'recall' })

    const request = { action: 'memory_edit', id: 'fact-1', revision: 'f1', text: 'winner' } as const
    const oldGate = Promise.withResolvers<void>()
    const newGate = Promise.withResolvers<void>()
    remote.editGate = oldGate.promise
    const superseded = store.execute(ctx, { ...request, text: 'superseded' })
    void superseded.catch(() => undefined)
    try {
      await until(() => remote.editEntered === 1)
      const reopened = open(directory, OPTIONS, remote)
      const recalled = await reopened.execute(ctx, { action: 'recall' })
      expect(recalled.items?.map((item) => item.id)).toEqual(['fact-1'])
      remote.editGate = undefined
      await expectCode(reopened.execute(ctx, request), 'precondition_failed')

      now += 120_000
      remote.editGate = newGate.promise
      const replacement = reopened.execute(ctx, request)
      void replacement.catch(() => undefined)
      await until(() => remote.editEntered === 2)
      oldGate.resolve()
      await expect(superseded).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_claim' },
      })
      newGate.resolve()
      expect(await replacement).toMatchObject({ status: 'edited' })
      const item: unknown = expect.objectContaining({ id: 'fact-1' })
      expect(remote.calls.filter((call) => call.method === 'edit')).toEqual([
        { method: 'edit', detail: { item, text: 'winner' } },
      ])
    } finally {
      oldGate.resolve()
      newGate.resolve()
    }
  })

  it('quarantines an interrupted dispatched edit across reopen and preserves siblings', async () => {
    let now = 4_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    await store.execute(ctx, { action: 'retain', text: 'unrelated note' })
    const source = remote.retains[0]?.source
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const original = recalledItem(await store.execute(ctx, { action: 'recall', query: 'raw' }))
    remote.errors.recall = undefined
    remote.records = [
      fact('fact-1', 'f1', source),
      fact('fact-2', 'g1', source),
      observation('obs-1', 'o1', [source], 'derived from fact-1', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
      observation('obs-2', 'p1', [source], 'derived from fact-2', undefined, [
        { id: 'fact-2', revision: 'g1' },
      ]),
    ]
    const { items: remembered } = await store.execute(ctx, { action: 'recall' })
    assert.isDefined(remembered)
    const reply = Promise.withResolvers<void>()
    remote.onEdit = () => reply.promise
    const editText = 'POST_DISPATCH_CORRECTION_NOT_STORED'
    const request = { action: 'memory_edit', id: 'fact-1', revision: 'f1', text: editText } as const
    const interrupted = store.execute(ctx, request).catch(() => undefined)
    try {
      await until(() => remote.calls.some((call) => call.method === 'edit'))
      store.close()
      const reopened = open(directory, OPTIONS, remote)
      expect(reopened.current(ctx.space, original)).toBe(false)
      const current = remembered.filter((item) => reopened.current(ctx.space, item))
      expect(sortedItemKeys(current)).toEqual(['fact-2', 'obs-2'])
      remote.errors.recall = new ProviderError('unavailable', 'offline')
      expect(await reopened.execute(ctx, { action: 'recall' })).toMatchObject({
        source: 'fallback',
        items: [{ text: 'unrelated note' }],
      })
      expect(await reopened.execute(ctx, { action: 'recall', query: 'raw' })).toMatchObject({
        source: 'fallback',
        items: [],
      })

      now += 120_000
      remote.errors.recall = undefined
      const stale = await reopened.execute(ctx, { action: 'recall' })
      expect(sortedItemKeys(stale.items)).toEqual(['fact-2', 'obs-2'])
      await expectCode(reopened.execute(ctx, request), 'gone')
      expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
      expect(allFileText(directory)).not.toContain(editText)

      remote.records.unshift(fact('fact-1', 'f2', source, editText))
      const corrected = await reopened.execute(ctx, { action: 'recall' })
      expect(sortedItemKeys(corrected.items, ({ id, revision }) => `${id}@${revision}`)).toEqual([
        'fact-1@f2',
        'fact-2@g1',
        'obs-2@p1',
      ])
    } finally {
      store.close()
      reply.resolve()
      await interrupted
    }
  })

  it('restores visibility on definitive non-delivery even across a concurrent reopen', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'original')]
    const remembered = recalledItem(await store.execute(ctx, { action: 'recall' }))
    const reply = Promise.withResolvers<void>()
    remote.onEdit = () => reply.promise
    const request = {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'corrected',
    } as const
    const edit = store.execute(ctx, request)
    void edit.catch(() => undefined)
    try {
      await until(() => remote.calls.some((call) => call.method === 'edit'))
      const reopened = open(directory, OPTIONS, remote)
      expect(reopened.current(ctx.space, remembered)).toBe(false)
      reply.reject(new ProviderError('unavailable', 'request was not sent'))
      await expect(edit).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'unavailable' },
      })
      expect(reopened.current(ctx.space, remembered)).toBe(true)
      remote.errors.recall = new ProviderError('unavailable', 'offline')
      const fallback = await reopened.execute(ctx, { action: 'recall', query: 'raw original' })
      expect(fallback.items?.[0]?.text).toBe('raw original')

      remote.onEdit = undefined
      expect(await reopened.execute(ctx, request)).toMatchObject({ status: 'edited' })
    } finally {
      reply.resolve()
    }
  })

  it('does not suppress an unchanged fact when edit preflight is cancelled', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'original')]
    const recalled = await store.execute(ctx, { action: 'recall' })
    const factItem = recalledItem(recalled)
    const gate = Promise.withResolvers<void>()
    remote.editGate = gate.promise
    const controller = new AbortController()
    const edit = store.execute(context({ signal: controller.signal }), {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'corrected',
    })
    await settleMicrotasks()
    controller.abort()
    gate.resolve()
    await expectCode(edit, 'cancelled')
    expect(remote.calls.some((call) => call.method === 'edit')).toBe(false)
    expect(store.current(ctx.space, factItem)).toBe(true)
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const fallback = await store.execute(ctx, { action: 'recall', query: 'raw original' })
    expect(fallback.source).toBe('fallback')
    expect(fallback.items?.[0]?.text).toBe('raw original')
  })

  it('suppresses a landed edit before rechecking delivery authorization', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'original')]
    const recalled = await store.execute(ctx, { action: 'recall' })
    const factItem = recalledItem(recalled)
    let verifyCalls = 0
    let failAfterEdit = false
    remote.onEdit = () => {
      failAfterEdit = true
    }
    const guarded = context({
      verify: async () => {
        verifyCalls += 1
        if (failAfterEdit && verifyCalls >= 3) {
          throw new MemoryError('target_denied', 'grant lost after dispatch')
        }
      },
    })
    await expectCode(
      store.execute(guarded, {
        action: 'memory_edit',
        id: 'fact-1',
        revision: 'f1',
        text: 'corrected',
      }),
      'target_denied',
    )
    expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
    expect(store.current(ctx.space, factItem)).toBe(false)
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const fallback = await store.execute(ctx, { action: 'recall', query: 'raw original' })
    expect(fallback.source).toBe('fallback')
    expect(fallback.items).toEqual([])
  })

  it('rejects edits through a suppressed original or processed source credential', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'raw original' })
    assertCredential(saved)
    const source = remote.retains[0]?.source
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const localItem = recalledItem(await store.execute(ctx, { action: 'recall' }))
    remote.errors.recall = undefined
    remote.records = [
      fact('fact-1', 'f1', source, 'fact one'),
      fact('fact-2', 'g1', source, 'sibling fact'),
    ]
    await store.execute(ctx, { action: 'recall' })
    await store.execute(ctx, {
      action: 'memory_edit',
      id: 'fact-1',
      revision: 'f1',
      text: 'corrected',
    })
    await expectCode(
      store.execute(ctx, {
        action: 'memory_edit',
        id: localItem.id,
        revision: localItem.revision,
        text: 'stale original edit',
      }),
      'precondition_failed',
    )
    await expectCode(
      store.execute(ctx, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'source credential edit',
      }),
      'scope_invalid',
    )
    expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
    const after = await store.execute(ctx, { action: 'recall' })
    expect(after.items?.map((item) => item.id)).toContain('fact-2')
  })

  it('scrubs forgotten originals on source deletion and enforces credential scope', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'PLAINTEXT_TO_SCRUB' })
    assertCredential(saved)
    const { id, revision } = saved
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const localItem = recalledItem(await store.execute(ctx, { action: 'recall' }))
    remote.errors.recall = undefined
    await store.execute(ctx, { action: 'forget', id, revision })
    await expectCode(
      store.execute(ctx, {
        action: 'memory_delete',
        id: localItem.id,
        revision: localItem.revision,
        scope: 'source',
      }),
      'scope_invalid',
    )
    await store.execute(ctx, { action: 'memory_delete', id, revision, scope: 'source' })
    const raw = new DatabaseSync(databaseFile(directory))
    const row = raw.prepare('SELECT state, text FROM records WHERE id = ?').get(localItem.id)
    raw.close()
    expect(row?.state).toBe('deleted')
    expect(row?.text).toBe('')
  })

  it('applies local suppression before the provider limit', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw' })
    const source = remote.retains[0]?.source
    remote.records = [
      fact('fact-1', 'f1', source, 'first fact'),
      fact('fact-2', 'f2', source, 'second fact'),
    ]
    await store.execute(ctx, { action: 'recall' })
    remote.errors.deleteRecord = new ProviderError('rejected', 'DELETE is not supported')
    await store.execute(ctx, {
      action: 'memory_delete',
      id: 'fact-1',
      revision: 'f1',
      scope: 'record',
    })
    const limited = await store.execute(ctx, { action: 'recall', limit: 1 })
    expect(limited.items?.map((item) => item.id)).toEqual(['fact-2'])
  })

  it('limits observation suppression to the selected observation and reports unconfirmed forget', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [
      fact('fact-1', 'f1', source, 'fact one'),
      observation('obs-a', 'a1', [source], 'observation a', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
      observation('obs-b', 'b1', [source], 'observation b', undefined, [
        { id: 'fact-1', revision: 'f1' },
      ]),
    ]
    await store.execute(ctx, { action: 'recall' })
    remote.errors.forget = new ProviderError('not_found', 'ownership not proven')
    const result = await store.execute(ctx, {
      action: 'forget',
      id: 'obs-a',
      revision: 'a1',
    })
    expect(result.status).toBe('pending_verify')
    remote.errors.forget = undefined
    const after = await store.execute(ctx, { action: 'recall' })
    expect(after.items?.some((item) => item.id === 'obs-b')).toBe(true)
    expect(after.items?.some((item) => item.id === 'obs-a')).toBe(false)
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const fallback = await store.execute(ctx, { action: 'recall' })
    expect(fallback.source).toBe('fallback')
    expect(fallback.items?.some((item) => item.sourceId === source.id)).toBe(true)
  })

  it('fences a replayed retain at actual dispatch when the record changes during preflight', async () => {
    let now = 3_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    remote.errors.retain = new ProviderError('unavailable', 'offline')
    await store.execute(ctx, { action: 'retain', text: 'pending body' })
    expect(remote.retains).toHaveLength(1)
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const localItem = recalledItem(await store.execute(ctx, { action: 'recall' }))
    remote.errors.recall = undefined
    remote.errors.retain = undefined
    now += 10_000
    const gate = Promise.withResolvers<void>()
    remote.retainGate = gate.promise
    await store.execute(ctx, { action: 'recall' })
    await until(() => remote.retainEntered === 2)
    await store.execute(ctx, {
      action: 'forget',
      id: localItem.id,
      revision: localItem.revision,
    })
    gate.resolve()
    await settleMicrotasks()
    expect(remote.retains).toHaveLength(1)
  })

  it('keeps status read-only for children', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'status text' })
    assertCredential(saved)
    const { id, revision } = saved
    remote.statusValue = 'ready'
    const readOnly = await store.status(context({ canWrite: false }), id, revision)
    expect(readOnly.status).toBe('ready')
    const file = databaseFile(directory)
    const query = (): unknown => {
      const raw = new DatabaseSync(file)
      const row = raw.prepare('SELECT remote_status FROM records LIMIT 1').get()
      raw.close()
      return row?.remote_status
    }
    expect(query()).toBe('accepted')
    const root = await store.status(ctx, id, revision)
    expect(root.status).toBe('ready')
    expect(query()).toBe('ready')
  })

  it('returns receipt status on the saved source credential and never blocks a recall on replay', async () => {
    let now = 2_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'receipt status' })
    assertCredential(saved)
    expect(saved.status).toBe('accepted')
    expect(saved.id).toBe(remote.retains[0]?.source.id)
    expect(saved.revision).toBe(remote.retains[0]?.source.revision)

    for (const value of ['processing', 'ready', 'no_facts', 'unknown', 'failed'] as const) {
      remote.statusValue = value
      // oxlint-disable-next-line no-await-in-loop -- Keep the fixture status fixed for this call.
      const receipt = await store.status(ctx, saved.id, saved.revision)
      expect(receipt.status).toBe(value)
      expect(receipt.id).toBe(saved.id)
    }
    await expectCode(store.status(ctx, saved.id, 'stale-revision'), 'precondition_failed')

    const fresh = await store.execute(ctx, { action: 'retain', text: 'unavailable status' })
    assertCredential(fresh)
    remote.errors.status = new ProviderError('unavailable', 'offline')
    const accepted = await store.status(ctx, fresh.id, fresh.revision)
    expect(accepted.status).toBe('accepted')

    // A pending replay must not keep a recall waiting.
    remote.errors.status = undefined
    remote.errors.retain = new ProviderError('unavailable', 'offline')
    const pending = await store.execute(ctx, { action: 'retain', text: 'slow replay' })
    expect(pending.status).toBe('pending_sync')
    now += 10_000
    remote.errors.retain = undefined
    const gate = Promise.withResolvers<void>()
    remote.retainGate = gate.promise
    let done = false
    const recall = store.execute(ctx, { action: 'recall' })
    void recall.then(() => {
      done = true
    })
    await settleMicrotasks()
    expect(done).toBe(true)
    await recall
    gate.resolve()
    await until(() => remote.retains.length === 4)
  })

  it('rejects observations whose proof cites a suppressed fact revision', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    remote.errors.deleteRecord = new ProviderError('rejected', 'DELETE is not supported')
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw source' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'suppressed fact')]
    await store.execute(ctx, { action: 'recall' })
    await store.execute(ctx, {
      action: 'memory_delete',
      id: 'fact-1',
      revision: 'f1',
      scope: 'record',
    })
    remote.records = [
      {
        id: 'obs-stale',
        revision: 'o1',
        kind: 'observation',
        text: 'contains deleted fact',
        time: '2026-01-03T00:00:00.000Z',
        sources: [source],
        proof: [{ id: 'fact-1', revision: 'f1' }],
      },
      observation('obs-fresh', 'o2', [source], 'other observation'),
    ]
    const after = await store.execute(ctx, { action: 'recall' })
    expect(after.items?.map((item) => item.id)).toEqual(['obs-fresh'])
  })

  it('deletes sources only by explicit source credentials and reports uncertain remote deletions', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'source text' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'from source')]
    await store.execute(ctx, { action: 'recall' })

    await expectCode(
      store.execute(ctx, {
        action: 'memory_delete',
        id: 'fact-1',
        revision: 'f1',
        scope: 'source',
      }),
      'scope_invalid',
    )
    expect(remote.calls.filter((call) => call.method === 'deleteSource')).toHaveLength(0)

    remote.errors.deleteSource = new ProviderError('not_found', 'still processing')
    const uncertain = await store.execute(ctx, {
      action: 'memory_delete',
      id: source.id,
      revision: source.revision,
      scope: 'source',
    })
    expect(uncertain.status).toBe('pending_verify')
    expect(uncertain.note).toContain('外部')
    expect(remote.calls.filter((call) => call.method === 'deleteSource')).toHaveLength(1)
    const after = await store.execute(ctx, { action: 'recall' })
    expect(after.items).toEqual([])
    void saved
  })

  it('keeps dual record deletion narrower than source deletion', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'dual record' })
    assertCredential(saved)
    const source = remote.retains[0]?.source
    await expectCode(
      store.execute(ctx, {
        action: 'memory_delete',
        id: saved.id,
        revision: saved.revision,
        scope: 'record',
      }),
      'scope_invalid',
    )
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    const localItem = recalledItem(await store.execute(ctx, { action: 'recall' }))
    remote.errors.recall = undefined
    const recordDelete = await store.execute(ctx, {
      action: 'memory_delete',
      id: localItem.id,
      revision: localItem.revision,
      scope: 'record',
    })
    expect(recordDelete.status).toBe('deleted')
    expect(remote.calls.filter((call) => call.method === 'deleteSource')).toHaveLength(0)
    remote.records = [fact('fact-keep', 'f1', source, 'external fact remains')]
    const recalled = await store.execute(ctx, { action: 'recall' })
    expect(recalled.items?.map((item) => item.id)).toEqual(['fact-keep'])
  })

  it('bumps generation when remote metadata changes during recall, not on unchanged reads', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, OPTIONS, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'registered source' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'one')]
    const before = store.generation
    const first = await store.execute(ctx, { action: 'recall' })
    expect(first.items?.length).toBe(1)
    const afterFirst = store.generation
    expect(afterFirst).toBeGreaterThan(before)
    await store.execute(ctx, { action: 'recall' })
    expect(store.generation).toBe(afterFirst)
    remote.records = [fact('fact-1', 'f2', source, 'two')]
    const second = await store.execute(ctx, { action: 'recall' })
    expect(second.items?.[0]?.revision).toBe('f2')
    expect(store.generation).toBeGreaterThan(afterFirst)
  })
})

describe('external-only LegendLore', () => {
  it('never stores provider bodies on disk and exposes only unambiguous source references', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, { ...OPTIONS, fallback: false }, remote)
    const ctx = context()
    const secret = 'EXTERNAL_ONLY_BODY_9f3c1a'
    const saved = await store.execute(ctx, { action: 'retain', text: secret })
    assertCredential(saved)
    expect(saved.status).toBe('accepted')
    expect(saved.id).toBe(remote.retains[0]?.source.id)
    expect(saved.revision).toBe(remote.retains[0]?.source.revision)
    expect(allFileText(directory)).not.toContain(secret)
    await expectCode(
      store.execute(ctx, {
        action: 'memory_delete',
        id: saved.id,
        revision: saved.revision,
        scope: 'record',
      }),
      'scope_invalid',
    )

    const source = remote.retains[0]?.source
    await store.execute(ctx, { action: 'retain', text: 'second external source' })
    const secondSource = remote.retains[1]?.source
    remote.records = [
      fact('fact-1', 'f1', source, 'provider fact body'),
      observation('obs-many', 'o1', [source, secondSource], 'multi source observation'),
    ]
    const recalled = await store.execute(ctx, { action: 'recall' })
    const rememberedFact = recalledItem(recalled, 'fact-1')
    const rememberedObs = recalledItem(recalled, 'obs-many')
    expect(rememberedFact.sourceId).toBe(source.id)
    expect(rememberedFact.sourceRevision).toBe(source.revision)
    expect(rememberedFact.actions).toContain('memory_delete')
    expect(rememberedObs.sourceId).toBeUndefined()
    expect(rememberedObs.actions).not.toContain('memory_edit')
    expect(rememberedObs.actions).not.toContain('memory_delete')
    expect(allFileText(directory)).not.toContain('provider fact body')
    expect(allFileText(directory)).not.toContain('multi source observation')

    // Availability failures are explicit, never local fallback.
    remote.errors.recall = new ProviderError('unavailable', 'offline')
    await expectCode(store.execute(ctx, { action: 'recall' }), 'upstream_error')
  })

  it('does not replay pure external retained bodies on unknown outcomes and reconciles by operation id', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, { ...OPTIONS, fallback: false }, remote)
    const ctx = context()
    const body = 'PURE_EXTERNAL_UNKNOWN_BODY_a81d'
    remote.errors.retain = new ProviderError('unknown', 'lost acknowledgement')
    const result = await store.execute(ctx, { action: 'retain', text: body })
    expect(result.status).toBe('pending_verify')
    expect(remote.retains).toHaveLength(1)
    const operationId = remote.retains[0]?.operationId
    expect(allFileText(directory)).not.toContain(body)

    remote.errors.retain = undefined
    remote.statusValue = 'ready'
    await store.execute(ctx, { action: 'retain', text: 'second' })
    expect(remote.retains).toHaveLength(2)
    await until(() => remote.statuses.some((entry) => entry.operationId === operationId))
    expect(remote.retains.filter((call) => call.operationId === operationId)).toHaveLength(1)
    expect(remote.statuses.some((entry) => entry.operationId === operationId)).toBe(true)
    // The unknown source was never resubmitted (only the new second source).
    expect(remote.retains.filter((call) => call.operationId === operationId)).toHaveLength(1)
  })

  it('rejects wrong scope and stale credentials for a pending source cleanup', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const remoteStore = open(directory, { ...OPTIONS, fallback: false }, remote)
    const ctx = context()
    const saved = await remoteStore.execute(ctx, { action: 'retain', text: 'source to delete' })
    assertCredential(saved)
    const { id, revision } = saved
    remote.errors.deleteSource = new ProviderError('unavailable', 'offline')
    const first = await remoteStore.execute(ctx, {
      action: 'memory_delete',
      id,
      revision,
      scope: 'source',
    })
    expect(['pending_delete', 'pending_verify', 'partial']).toContain(first.status)
    await expectCode(
      remoteStore.execute(ctx, { action: 'memory_delete', id, revision, scope: 'record' }),
      'gone',
    )
    await expectCode(
      remoteStore.execute(ctx, {
        action: 'memory_delete',
        id,
        revision: 'stale-revision',
        scope: 'source',
      }),
      'precondition_failed',
    )
  })

  it('flags facts from another source environment in external-only mode', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, { ...OPTIONS, fallback: false }, remote)
    await store.execute(context({ nodeId: 'node-a' }), { action: 'retain', text: 'machine note' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'environment fact')]
    const same = await store.execute(context({ canWrite: false, nodeId: 'node-a' }), {
      action: 'recall',
    })
    expect(same.items?.[0]?.differentEnvironment).toBeUndefined()
    const other = await store.execute(context({ canWrite: false, nodeId: 'node-b' }), {
      action: 'recall',
    })
    expect(other.items?.[0]?.differentEnvironment).toBe(true)
    expect(JSON.stringify(other)).not.toContain('node-a')
    expect(JSON.stringify(other)).not.toContain('node-b')
  })

  it('reports receipt status for external sources including zero-fact ready outcomes', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, { ...OPTIONS, fallback: false }, remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'external receipt' })
    assertCredential(saved)
    const { id, revision } = saved
    expect(saved.status).toBe('accepted')
    expect(id).toBe(remote.retains[0]?.source.id)
    remote.statusValue = 'no_facts'
    const receipt = await store.status(ctx, id, revision)
    expect(receipt).toMatchObject({ status: 'no_facts', id, revision })
    remote.statusValue = 'ready'
    expect((await store.status(ctx, id)).status).toBe('ready')
    remote.statusValue = 'processing'
    expect((await store.status(ctx, id)).status).toBe('processing')
  })

  it('reports definite retain failure without keeping the body', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, { ...OPTIONS, fallback: false }, remote)
    remote.errors.retain = new ProviderError('unavailable', 'offline')
    await expectCode(
      store.execute(context(), { action: 'retain', text: 'NOT_STORED_BODY_77c' }),
      'upstream_error',
    )
    expect(allFileText(directory)).not.toContain('NOT_STORED_BODY_77c')
    remote.errors.retain = undefined
    await store.execute(context(), { action: 'retain', text: 'fresh' })
    expect(remote.retains).toHaveLength(2)
  })
})
