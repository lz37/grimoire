import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, assert, describe, expect, it, vi } from 'vitest'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { memorySpace } from '#legendlore/common/spaces'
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

const OPTIONS = { name: 'fixture', namespace: 'fixture-store' }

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
  statusGate: Promise<void> | undefined
  editGate: Promise<void> | undefined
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
    if (this.statusGate !== undefined) await this.statusGate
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

function open(directory: string, remote?: RemoteMemory): MemoryService {
  const store = remote
    ? compose(
        new FactProvider(new Ledger(directory, { ...OPTIONS, client: remote }), {
          recallCacheMs: 0,
        }),
      )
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
): RemoteRecord & { revision: string } {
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

function assertCredential(
  result: MemoryResult | MemoryItem | undefined,
): asserts result is (MemoryResult | MemoryItem) & SourceVersion {
  assert(result?.id && result.revision, 'expected a memory credential')
}

function recalledItem({ items }: MemoryResult, id?: string): MemoryItem & { revision: string } {
  const item = id === undefined ? items?.[0] : items?.find((entry) => entry.id === id)
  assertCredential(item)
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
    await expectCode(store.execute(ctx, { action: 'recall', limit: 1.5 }), 'scope_invalid')
    const current = await store.execute(ctx, { action: 'recall', query: 'v2' })
    expect(current.items?.map((item) => item.id)).toEqual([id])
    const otherItems = await store.execute(other, { action: 'recall' })
    expect(otherItems.items).toEqual([])
  })

  it('matches terms after a long query prefix', async () => {
    const store = open(tempDirectory())
    const ctx = context()
    const text = 'violet orchard'
    await store.execute(ctx, { action: 'retain', text })
    const prefix = Array.from({ length: 40 }, (_, index) => `term${index}`).join(' ')
    const found = await store.execute(ctx, { action: 'recall', query: `${prefix} ${text}` })
    expect(found.items?.map((item) => item.text)).toEqual([text])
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

  it('reopens and scrubs a forgotten record from the existing Local layout', async () => {
    const directory = tempDirectory()
    const ctx = context()
    const id = 'legacy-local-record'
    const revision = 'local-revision'
    const text = 'FORGOTTEN_LOCAL_PLAINTEXT'
    const file = join(directory, 'legend-local.sqlite')
    const raw = new DatabaseSync(file)
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE records (
          id TEXT PRIMARY KEY,
          space TEXT NOT NULL,
          binding TEXT NOT NULL,
          revision TEXT NOT NULL,
          text TEXT NOT NULL,
          time TEXT NOT NULL,
          time_ms INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          node_id TEXT,
          state TEXT NOT NULL,
          fallback INTEGER NOT NULL,
          remote_doc_id TEXT,
          remote_revision TEXT,
          remote_status TEXT NOT NULL,
          remote_operation_id TEXT,
          remote_attempts INTEGER NOT NULL DEFAULT 0,
          remote_next_ms INTEGER NOT NULL DEFAULT 0,
          verify_attempts INTEGER NOT NULL DEFAULT 0
        );
      `)
      raw
        .prepare(
          `INSERT INTO records (id, space, binding, revision, text, time, time_ms, seq, state,
          fallback, remote_status) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 'active', 1, 'local')`,
        )
        .run(id, ctx.space, ctx.binding, revision, text, '1970-01-01T00:00:00.000Z')
    } finally {
      raw.close()
    }
    const local = open(directory)
    const saved = recalledItem(await local.execute(ctx, { action: 'recall' }))
    expect(saved).toMatchObject({ id, revision, text })
    expect(saved.sourceId).toBeUndefined()
    await local.execute(ctx, { action: 'forget', id, revision })
    local.close()

    const reopened = open(directory)
    expect((await reopened.execute(ctx, { action: 'recall' })).items).toEqual([])
    expect(await reopened.status(ctx, id, revision)).toMatchObject({ status: 'forgotten' })
    const request = { action: 'memory_delete', id, revision, scope: 'record' } as const
    await expectCode(
      reopened.execute(ctx, { ...request, revision: 'stale' }),
      'precondition_failed',
    )
    await expectCode(reopened.execute(context({ space: 'project:other' }), request), 'gone')
    expect(await reopened.execute(ctx, request)).toMatchObject({
      source: 'local',
      status: 'deleted',
    })
    expect(await reopened.status(ctx, id, revision)).toMatchObject({ status: 'deleted' })
    const scrubbed = new DatabaseSync(file)
    try {
      expect(scrubbed.prepare('SELECT text FROM records WHERE id = ?').get(id)?.text).toBe('')
    } finally {
      scrubbed.close()
    }
  })

  it.each([true, false])('rejects retired fallback settings (%s)', (fallback) => {
    const settings = { provider: 'local', fallback }
    expect(() => createMemoryService(tempDirectory(), settings)).toThrow(/fallback/)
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
    const a = context({ space: 'project:a' })
    const b = context({ space: 'project:b' })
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

describe('external LegendLore with fact extraction', () => {
  it('keeps a shared fact bound to its complete source and invalidates derived results on every tag', async () => {
    const remote = new FakeRemote()
    const store = open(tempDirectory(), remote)
    const project = 'project:/example.test/Team/global'
    const full = context({ space: memorySpace(['node:dev', project, 'global']) })
    const subset = context({ space: project })
    const saved = await store.execute(full, { action: 'retain', text: 'shared origin' })
    assertCredential(saved)
    const source = { id: saved.id, revision: saved.revision, space: full.space }
    const hit = { ...fact('a', '1', source), space: full.space }
    const sibling = { ...fact('b', '1', source), space: full.space }
    const summary = {
      ...observation('summary', '2', [source], 'derived'),
      space: project,
      proof: [{ id: hit.id, revision: hit.revision, space: full.space }],
    }
    remote.records = [hit, summary, sibling, hit]
    const result = await store.execute(subset, { action: 'recall' })
    expect(sortedItemKeys(result.items)).toEqual(['a', 'b', 'summary'])
    const shared = recalledItem(result, 'a')
    const derived = recalledItem(result, 'summary')
    expect(shared.actions).toEqual([])
    expect(JSON.stringify(result)).not.toContain('node:dev')
    expect(store.current(project, shared)).toBe(true)
    expect(store.current('node:elsewhere', shared)).toBe(false)
    const mutation = { action: 'forget', id: 'a', revision: '1' } as const
    await expectCode(store.execute(subset, mutation), 'gone')
    const all = context({ space: memorySpace([project, 'node:dev', 'global', project]) })
    const matched = await store.execute(all, { action: 'recall', match: 'all' })
    expect(sortedItemKeys(matched.items)).toEqual(['a', 'b'])
    await store.execute(all, mutation)
    expect(store.current(project, shared)).toBe(false)
    expect(store.current(project, derived)).toBe(false)
    expect(sortedItemKeys((await store.execute(subset, { action: 'recall' })).items)).toEqual(['b'])
  })

  it('scopes remote retains and distinguishes a healthy empty result from provider failures', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
    const ctx = context()
    const local = open(directory)
    await local.execute(ctx, { action: 'retain', text: 'standalone local body' })
    const saved = await store.execute(ctx, { action: 'retain', text: 'external input body' })
    expect(saved.status).toBe('accepted')
    expect(remote.retains).toHaveLength(1)
    const call = remote.retains[0]
    expect(call.source).toEqual({ id: saved.id, revision: saved.revision })
    expect(call.text).toBe('external input body')
    expect(call.tag).toBe(ctx.space)

    remote.records = [fact('fact-1', 'r1', call.source, 'computed fact')]
    const healthy = await store.execute(ctx, { action: 'recall', query: 'computed' })
    expect(healthy.source).toBe('fixture')
    expect(healthy.items?.map((item) => item.id)).toEqual(['fact-1'])
    expect(healthy.items?.[0]).toMatchObject({ sourceId: saved.id, sourceRevision: saved.revision })
    expect(remote.calls.find((entry) => entry.method === 'recall')?.detail.tag).toBe(call.tag)

    remote.records = []
    expect(await store.execute(ctx, { action: 'recall', query: 'standalone' })).toEqual({
      source: 'fixture',
      items: [],
    })
    for (const kind of ['unavailable', 'contract', 'rejected', 'not_found', 'conflict'] as const) {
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

  it.each(['hit', 'failure'] as const)(
    'denies delivery if recall returns a %s after binding revocation',
    async (outcome) => {
      const remote = new FakeRemote()
      const store = open(tempDirectory(), remote)
      await store.execute(context(), { action: 'retain', text: 'restricted source' })
      const source = remote.retains[0].source
      let authorized = true
      const reader = context({
        canWrite: false,
        verify: async () => {
          if (!authorized) throw new MemoryError('target_denied', 'binding revoked')
        },
      })
      remote.recall = async () => {
        authorized = false
        if (outcome === 'failure') throw new ProviderError('unavailable', 'offline')
        return [fact('restricted-fact', 'r1', source)]
      }
      await expectCode(store.execute(reader, { action: 'recall' }), 'target_denied')
    },
  )

  it('quarantines stale facts and only their dependent observations on edit', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'old raw fact' })
    const source = remote.retains[0]?.source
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
  })

  it('quarantines unsupported hard fact deletion locally and reports the provider limitation', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    remote.errors.deleteRecord = new ProviderError('rejected', 'DELETE is not supported')
    const store = open(directory, remote)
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
    const store = open(directory, remote)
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
    const store = open(directory, remote)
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
      const reopened = open(directory, remote)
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
    const store = open(directory, remote)
    const ctx = context()
    const input = 'PRE_DISPATCH_SOURCE_NOT_STORED'
    await store.execute(ctx, { action: 'retain', text: input })
    const source = remote.retains[0]?.source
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
      const reopened = open(directory, remote)
      const current = remembered.filter((item) => reopened.current(ctx.space, item))
      expect(sortedItemKeys(current)).toEqual(['fact-2', 'obs-2'])

      now += 120_000
      const stale = await reopened.execute(ctx, { action: 'recall' })
      expect(sortedItemKeys(stale.items)).toEqual(['fact-2', 'obs-2'])
      await expectCode(reopened.execute(ctx, request), 'gone')
      expect(remote.calls.filter((call) => call.method === 'edit')).toHaveLength(1)
      const disk = allFileText(directory)
      expect(disk).not.toContain(input)
      expect(disk).not.toContain(editText)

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
    const store = open(directory, remote)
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
      const reopened = open(directory, remote)
      expect(reopened.current(ctx.space, remembered)).toBe(false)
      reply.reject(new ProviderError('unavailable', 'request was not sent'))
      await expect(edit).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'unavailable' },
      })
      expect(reopened.current(ctx.space, remembered)).toBe(true)
      expect((await reopened.execute(ctx, { action: 'recall' })).items).toEqual([remembered])

      remote.onEdit = undefined
      expect(await reopened.execute(ctx, request)).toMatchObject({ status: 'edited' })
    } finally {
      reply.resolve()
    }
  })

  it('does not suppress an unchanged fact when edit preflight is cancelled', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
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
    await until(() => remote.editEntered === 1)
    controller.abort()
    gate.resolve()
    await expectCode(edit, 'cancelled')
    expect(remote.calls.some((call) => call.method === 'edit')).toBe(false)
    expect(store.current(ctx.space, factItem)).toBe(true)
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([factItem])
  })

  it('suppresses a landed edit before rechecking delivery authorization', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'raw original' })
    const source = remote.retains[0]?.source
    remote.records = [fact('fact-1', 'f1', source, 'original')]
    const recalled = await store.execute(ctx, { action: 'recall' })
    const factItem = recalledItem(recalled)
    let failAfterEdit = false
    remote.onEdit = () => {
      failAfterEdit = true
    }
    const guarded = context({
      verify: async () => {
        if (failAfterEdit) {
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
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([])
  })

  it('does not accept a processed source receipt as an editable fact', async () => {
    const remote = new FakeRemote()
    const store = open(tempDirectory(), remote)
    const ctx = context()
    const saved = await store.execute(ctx, { action: 'retain', text: 'source input' })
    assertCredential(saved)
    const source = remote.retains[0].source
    remote.records = [fact('fact-1', 'f1', source), fact('fact-2', 'g1', source)]
    expect((await store.status(ctx, saved.id, saved.revision)).status).toBe('ready')
    await store.execute(ctx, { action: 'recall' })
    await expectCode(
      store.execute(ctx, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'source credential edit',
      }),
      'gone',
    )
    expect(remote.calls.filter((call) => call.method === 'edit')).toEqual([])
    expect(sortedItemKeys((await store.execute(ctx, { action: 'recall' })).items)).toEqual([
      'fact-1',
      'fact-2',
    ])
  })

  it('applies local suppression before the provider limit', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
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
    const store = open(directory, remote)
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
    expect(sortedItemKeys(after.items)).toEqual(['fact-1', 'obs-b'])
    expect(await store.status(ctx, source.id, source.revision)).toMatchObject({ status: 'ready' })
  })

  it('keeps status read-only for children', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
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
      const row = raw.prepare('SELECT status FROM sources WHERE id = ?').get(id)
      raw.close()
      return row?.status
    }
    expect(query()).toBe('accepted')
    const root = await store.status(ctx, id, revision)
    expect(root.status).toBe('ready')
    expect(query()).toBe('ready')
  })

  it('returns the saved source receipt and does not block recall on reconciliation', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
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

    remote.errors.status = undefined
    remote.statusValue = 'ready'
    const gate = Promise.withResolvers<void>()
    remote.statusGate = gate.promise
    const checks = remote.statuses.length
    const generation = store.generation
    let done = false
    const recall = store.execute(ctx, { action: 'recall' }).then((result) => {
      done = true
      return result
    })
    try {
      await until(() => remote.statuses.length > checks)
      await settleMicrotasks()
      expect(done).toBe(true)
      expect(await recall).toMatchObject({ source: 'fixture', items: [] })
    } finally {
      gate.resolve()
    }
    await until(() => store.generation > generation)
  })

  it('rejects observations whose proof cites a suppressed fact revision', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    remote.errors.deleteRecord = new ProviderError('rejected', 'DELETE is not supported')
    const store = open(directory, remote)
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
    const store = open(directory, remote)
    const ctx = context()
    await store.execute(ctx, { action: 'retain', text: 'source text' })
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
  })

  it('bumps generation when remote metadata changes during recall, not on unchanged reads', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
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
    const store = open(directory, remote)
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

  it.each(['unknown', 'unavailable'] as const)(
    'reconciles a %s fault after retain dispatch without resubmitting or crossing bindings',
    async (kind) => {
      const directory = tempDirectory()
      const remote = new FakeRemote()
      const store = open(directory, remote)
      const ctx = context()
      const body = 'EXTERNAL_UNKNOWN_BODY_a81d'
      remote.errors.retain = new ProviderError(kind, 'lost acknowledgement')
      const result = await store.execute(ctx, { action: 'retain', text: body })
      expect(result.status).toBe('pending_verify')
      assertCredential(result)
      expect(remote.retains).toHaveLength(1)
      const { operationId, source } = remote.retains[0]
      expect(result).toMatchObject(source)
      expect(allFileText(directory)).not.toContain(body)
      store.close()

      const reopened = open(directory, remote)
      remote.errors.retain = undefined
      await reopened.execute(context({ canWrite: false }), { action: 'recall' })
      await reopened.execute(context({ binding: 'another-binding' }), { action: 'recall' })
      expect(remote.statuses).toEqual([])
      expect(remote.retains).toHaveLength(1)
      await reopened.execute(ctx, { action: 'recall' })
      await until(() => remote.statuses.length === 1)
      expect(remote.statuses).toEqual([{ operationId, source }])
      expect(remote.retains).toHaveLength(1)
    },
  )

  it('rejects wrong scope and stale credentials for a pending source cleanup', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const remoteStore = open(directory, remote)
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
    const store = open(directory, remote)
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
    const store = open(directory, remote)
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

  it.each(['revoked', 'cancelled'] as const)(
    'does not deliver or persist a status response to a %s reader',
    async (outcome) => {
      const remote = new FakeRemote()
      const store = open(tempDirectory(), remote)
      const saved = await store.execute(context(), { action: 'retain', text: 'receipt input' })
      assertCredential(saved)
      const generation = store.generation
      const gate = Promise.withResolvers<void>()
      remote.statusGate = gate.promise
      const controller = new AbortController()
      let authorized = true
      const ctx = context({
        signal: controller.signal,
        verify: async () => {
          if (!authorized) throw new MemoryError('target_denied', 'binding revoked')
        },
      })
      const status = store.status(ctx, saved.id, saved.revision)
      try {
        await until(() => remote.statuses.length === 1)
        if (outcome === 'revoked') authorized = false
        else controller.abort()
      } finally {
        gate.resolve()
      }
      await expectCode(status, outcome === 'revoked' ? 'target_denied' : 'cancelled')
      expect(store.generation).toBe(generation)
    },
  )

  it('reports proven preflight failure without keeping the body or a replayable receipt', async () => {
    const directory = tempDirectory()
    const remote = new FakeRemote()
    const store = open(directory, remote)
    const retain = vi
      .spyOn(remote, 'retain')
      .mockRejectedValueOnce(new ProviderError('unavailable', 'offline before dispatch'))
    const ctx = context()
    const body = 'NOT_STORED_BODY_77c'
    await expectCode(store.execute(ctx, { action: 'retain', text: body }), 'upstream_error')
    const attempted = retain.mock.calls[0]?.[1]
    assert.isDefined(attempted)
    expect(allFileText(directory)).not.toContain(body)
    store.close()

    const reopened = open(directory, remote)
    await expectCode(reopened.status(ctx, attempted.id, attempted.revision), 'gone')
    await reopened.execute(ctx, { action: 'recall' })
    expect(remote.retains).toEqual([])
    expect(remote.statuses).toEqual([])
    await reopened.execute(ctx, { action: 'retain', text: 'fresh' })
    expect(remote.retains.map((call) => call.text)).toEqual(['fresh'])
  })
})
