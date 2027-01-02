import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProviderError } from '#legendlore/common/remote'
import { compose } from '#legendlore/factory'
import { FactProvider } from '#legendlore/facts/provider'
import { Ledger } from '#legendlore/ledger/ledger'
import { openLegendDatabase, saveRemoteOp, writeTransaction } from '#legendlore/ledger/sqlite'

import type { MemoryRequest, MemoryResult, MemoryService } from '#legendlore/common/memory'
import type {
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceVersion,
} from '#legendlore/common/remote'
import type { LegendContext, RemoteMemory } from '#legendlore/common/types'

const OPTIONS = { name: 'fixture', namespace: 'fixture-recovery' }
const directories: string[] = []
const stores: MemoryService[] = []

class RecoveryRemote implements RemoteMemory {
  readonly documents = new Map<string, string>()
  readonly statuses: SourceVersion[] = []
  readonly deletes: SourceVersion[] = []
  readonly forgets: RemoteReference[] = []
  readonly proofs: { tag: string; reference: RemoteReference }[] = []
  records: RemoteRecord[] = []
  failRetain = false
  afterRetain: ((source: SourceVersion) => Promise<void>) | undefined
  deleteError: ProviderError | undefined
  beforeDelete: (() => Promise<void>) | undefined
  afterDelete: (() => Promise<void>) | undefined
  forgetProof = false
  retainedTag: string | undefined
  receiptStatus: 'processing' | 'ready' | 'failed' = 'ready'

  async recall(): Promise<RemoteRecord[]> {
    return this.records.filter((item) =>
      item.sources.every((source) => this.documents.get(source.id) === source.revision),
    )
  }

  async retain(
    scope: RemoteScope,
    source: SourceVersion,
    _text: string,
    operationId: string,
  ): Promise<{ operationId: string }> {
    scope.beforeWrite?.()
    this.retainedTag = scope.key
    if (this.failRetain) throw new ProviderError('unknown', 'retain receipt lost')
    this.documents.set(source.id, source.revision)
    await this.afterRetain?.(source)
    return { operationId }
  }

  async status(_scope: RemoteScope, source: SourceVersion) {
    this.statuses.push(source)
    return this.documents.get(source.id) === source.revision ? this.receiptStatus : 'unknown'
  }

  async deleteSource(scope: RemoteScope, source: SourceVersion): Promise<void> {
    if (this.documents.get(source.id) !== source.revision) {
      throw new ProviderError('not_found', 'no matching source')
    }
    await this.beforeDelete?.()
    await scope.verify()
    scope.signal.throwIfAborted()
    scope.check()
    scope.beforeWrite?.()
    this.deletes.push(source)
    if (this.deleteError !== undefined) throw this.deleteError
    // The provider's final by-ID effect does not itself check a revision.
    this.documents.delete(source.id)
    await this.afterDelete?.()
  }

  async forget(scope: RemoteScope, reference: RemoteReference): Promise<void> {
    scope.beforeWrite?.()
    this.forgets.push(reference)
    throw new ProviderError('unknown', 'forget receipt lost')
  }

  async isForgotten(scope: RemoteScope, reference: RemoteReference): Promise<boolean> {
    this.proofs.push({ tag: scope.key, reference })
    return this.forgetProof
  }

  async edit(): Promise<void> {
    throw new Error('unexpected edit')
  }

  async deleteRecord(scope: RemoteScope, item: RemoteReference): Promise<void> {
    const index = this.records.findIndex(
      ({ id, revision }) => id === item.id && revision === item.revision,
    )
    if (index === -1) throw new ProviderError('not_found', 'no matching record')
    scope.beforeWrite?.()
    this.records.splice(index, 1)
  }
}

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'legend-recovery-'))
  directories.push(path)
  return path
}

function open(path: string, remote: RecoveryRemote): MemoryService {
  const store = compose(new FactProvider(new Ledger(path, { ...OPTIONS, client: remote })))
  stores.push(store)
  return store
}

function context(overrides: Partial<LegendContext> = {}): LegendContext {
  return {
    space: 'project:recovery',
    binding: 'original-target',
    canWrite: true,
    signal: new AbortController().signal,
    check: () => {},
    verify: async () => {},
    ...overrides,
  }
}

function credential(result: MemoryResult): SourceVersion {
  if (result.id === undefined || result.revision === undefined) {
    throw new Error('retain did not produce a credential')
  }
  return { id: result.id, revision: result.revision }
}

function deleteRequest(source: SourceVersion): MemoryRequest {
  return { action: 'memory_delete', scope: 'source', ...source }
}

function fact(source: SourceVersion): RemoteRecord & { revision: string } {
  return {
    id: 'external-fact',
    revision: 'r1',
    kind: 'fact',
    text: 'remembered fact',
    time: '2026-01-01T00:00:00.000Z',
    sources: [source],
  }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return
    // oxlint-disable-next-line no-await-in-loop -- Let recovery advance before polling again.
    await Promise.resolve()
  }
  throw new Error('recovery did not make progress')
}

function openFixtureDatabase(path: string) {
  const name = readdirSync(path).find((entry) => entry.endsWith('.sqlite'))
  if (name === undefined) throw new Error('missing LegendLore database')
  return openLegendDatabase(join(path, name)).db
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('LegendLore cleanup recovery', () => {
  it('preserves external-only deletion across rejection, explicit retry and a pre-dispatch crash', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    const source = credential(
      await store.execute(ctx, { action: 'retain', text: 'external input' }),
    )
    remote.records = [fact(source)]
    expect((await store.execute(ctx, { action: 'recall' })).items?.map((item) => item.id)).toEqual([
      'external-fact',
    ])
    await store.status(ctx, source.id, source.revision)

    const request = deleteRequest(source)
    remote.deleteError = new ProviderError('rejected', 'credentials rejected')
    expect((await store.execute(ctx, request)).status).toBe('partial')
    expect(remote.documents.has(source.id)).toBe(true)
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([])
    await expect(
      store.execute(context({ binding: 'another-target' }), request),
    ).rejects.toMatchObject({ code: 'target_denied' })
    await expect(store.execute(context({ canWrite: false }), request)).rejects.toMatchObject({
      code: 'target_denied',
    })
    expect(remote.deletes).toHaveLength(1)

    const resume = Promise.withResolvers<void>()
    let preflight = false
    remote.deleteError = undefined
    remote.beforeDelete = async () => {
      preflight = true
      await resume.promise
    }
    const interrupted = store.execute(ctx, request)
    try {
      await until(() => preflight)
      store.close()
      remote.beforeDelete = undefined
      const reopened = open(path, remote)
      now += 120_000
      expect((await reopened.execute(ctx, { action: 'recall' })).items).toEqual([])
      await until(() => !remote.documents.has(source.id))
      expect(remote.deletes).toEqual([source, source])
    } finally {
      resume.resolve()
      await interrupted
    }
    expect(remote.deletes).toEqual([source, source])
  })

  it.each(['preflight', 'receipt'] as const)(
    'holds one cross-store claim and rejects stale work at the %s boundary',
    async (phase) => {
      let now = 2_000_000
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      const path = directory()
      const remote = new RecoveryRemote()
      const store = open(path, remote)
      const concurrent = open(path, remote)
      const ctx = context()
      const source = credential(await store.execute(ctx, { action: 'retain', text: 'old input' }))
      await store.status(ctx, source.id, source.revision)
      remote.deleteError = new ProviderError('unavailable', 'unsent delete')
      const request = deleteRequest(source)
      expect((await store.execute(ctx, request)).status).toBe('pending_delete')
      remote.deleteError = undefined
      now += 120_000

      let paused = false
      const receipt = Promise.withResolvers<void>()
      const pause = async (): Promise<void> => {
        if (paused) return
        paused = true
        await receipt.promise
      }
      if (phase === 'preflight') remote.beforeDelete = pause
      else remote.afterDelete = pause

      const running = store.execute(ctx, request)
      const replacement = { id: source.id, revision: 'replacement-revision' }
      const replacementCtx = context({ binding: 'replacement-target' })
      try {
        await until(() => paused)
        const competing = await concurrent.execute(ctx, request)
        expect(competing.status).toBe(phase === 'preflight' ? 'pending_delete' : 'pending_verify')
        expect(remote.deletes).toHaveLength(phase === 'preflight' ? 1 : 2)

        // Inject a replacement intent between the old claim and its dispatch or receipt.
        const db = openFixtureDatabase(path)
        try {
          writeTransaction(db, (inner) => {
            inner
              .prepare('DELETE FROM remote_ops WHERE space = ? AND kind = ? AND target_id = ?')
              .run(ctx.space, 'delete_source', source.id)
            saveRemoteOp(inner, {
              space: replacementCtx.space,
              binding: replacementCtx.binding,
              kind: 'delete_source',
              targetId: replacement.id,
              targetRevision: replacement.revision,
              metadata: {},
              state: 'pending',
              createdMs: now,
            })
          })
        } finally {
          db.close()
        }
        remote.documents.set(replacement.id, replacement.revision)
      } finally {
        receipt.resolve()
        const stale = await running
        expect(stale.status).not.toBe('deleted')
      }
      expect(remote.documents.get(replacement.id)).toBe(replacement.revision)
      expect((await concurrent.execute(replacementCtx, deleteRequest(replacement))).status).toBe(
        'deleted',
      )
      expect(remote.documents.has(replacement.id)).toBe(false)
      expect(remote.deletes).toEqual(
        phase === 'preflight' ? [source, replacement] : [source, source, replacement],
      )
    },
  )

  it('backs off unresolved receipts without starving due deletion across restart', async () => {
    let now = 3_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    remote.failRetain = true
    const unresolved = credential(await store.execute(ctx, { action: 'retain', text: 'unknown' }))
    remote.failRetain = false
    now += 1
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'known' }))
    await store.status(ctx, source.id, source.revision)
    remote.deleteError = new ProviderError('unavailable', 'unsent delete')
    expect((await store.execute(ctx, deleteRequest(source))).status).toBe('pending_delete')
    remote.deleteError = undefined
    const count = remote.statuses.filter((entry) => entry.id === unresolved.id).length
    now += 120_000

    await store.execute(ctx, { action: 'recall' })
    await until(() => remote.statuses.filter((entry) => entry.id === unresolved.id).length > count)
    store.close()
    const reopened = open(path, remote)
    await reopened.execute(ctx, { action: 'recall' })
    await until(() => !remote.documents.has(source.id))
    expect(remote.statuses.filter((entry) => entry.id === unresolved.id)).toHaveLength(count + 1)
  })

  it('follows accepted retain receipts through processing to a terminal outcome', async () => {
    let now = 3_500_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const remote = new RecoveryRemote()
    const store = open(directory(), remote)
    const ctx = context()
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'async input' }))
    remote.receiptStatus = 'processing'
    await store.execute(context({ canWrite: false }), { action: 'recall' })
    expect(remote.statuses).toEqual([])
    await store.execute(ctx, { action: 'recall' })
    await until(() => remote.statuses.length === 1)
    await store.execute(ctx, { action: 'recall' })
    expect(remote.statuses).toEqual([source])

    now += 120_000
    remote.receiptStatus = 'failed'
    await store.execute(ctx, { action: 'recall' })
    await until(() => remote.statuses.length === 2)
    const receipt = await store.status(ctx, source.id, source.revision)
    expect(receipt.status).toBe('failed')
    expect(remote.statuses).toEqual([source, source])
  })

  it('rejects an unrecognized persisted source receipt status without querying the provider', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    const { id, revision } = credential(
      await store.execute(ctx, { action: 'retain', text: 'status input' }),
    )
    const db = openFixtureDatabase(path)
    try {
      db.prepare('UPDATE sources SET status = ? WHERE space = ? AND id = ?').run(
        'unrecognized-status',
        ctx.space,
        id,
      )
    } finally {
      db.close()
    }
    await expect(store.status(ctx, id, revision)).rejects.toThrow('unknown remote status')
    expect(remote.statuses).toEqual([])
  })

  it('does not surface, submit or reconcile legacy records during external recovery', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    open(path, remote).close()
    const ctx = context()
    const revision = 'legacy-revision'
    const time = '1970-01-01T00:00:00.000Z'
    const text = 'old dual original'
    const db = openFixtureDatabase(path)
    try {
      const insert = db.prepare(
        `INSERT INTO records (id, space, binding, revision, text, time, time_ms, seq, state,
          fallback, remote_doc_id, remote_revision, remote_status, remote_operation_id)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, 'active', 1, ?, ?, ?, ?)`,
      )
      for (const status of ['pending', 'sending']) {
        insert.run(
          `legacy-record-${status}`,
          ctx.space,
          ctx.binding,
          revision,
          text,
          time,
          `legacy-source-${status}`,
          revision,
          status,
          `legacy-op-${status}`,
        )
      }
    } finally {
      db.close()
    }

    const reopened = open(path, remote)
    expect(await reopened.execute(ctx, { action: 'recall' })).toMatchObject({
      source: 'fixture',
      items: [],
    })
    expect(
      reopened.current(ctx.space, {
        id: 'legacy-record-pending',
        revision,
        text,
        time,
        kind: 'record',
        actions: [],
      }),
    ).toBe(false)
    await expect(reopened.status(ctx, 'legacy-source-sending', revision)).rejects.toMatchObject({
      code: 'gone',
    })
    expect(remote.documents.size).toBe(0)
    expect(remote.statuses).toEqual([])

    const migration = openFixtureDatabase(path)
    try {
      expect(
        migration.prepare('SELECT text, remote_status FROM records ORDER BY id').all(),
      ).toEqual([
        { text, remote_status: 'pending' },
        { text, remote_status: 'sending' },
      ])
    } finally {
      migration.close()
    }
  })

  it('fences a retain on preflight revocation and leaves no phantom receipt after restart', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    let writable = true
    const guarded: LegendContext = {
      ...ctx,
      get canWrite() {
        return writable
      },
    }
    const entered = Promise.withResolvers<SourceVersion>()
    const resume = Promise.withResolvers<void>()
    const send = remote.retain.bind(remote)
    vi.spyOn(remote, 'retain').mockImplementationOnce(async (...args) => {
      entered.resolve(args[1])
      await resume.promise
      return send(...args)
    })
    const retaining = store.execute(guarded, { action: 'retain', text: 'never sent' })
    try {
      const unsent = await entered.promise
      writable = false
      resume.resolve()
      await expect(retaining).rejects.toMatchObject({ code: 'target_denied' })
      store.close()

      const reopened = open(path, remote)
      await reopened.execute(ctx, { action: 'recall' })
      await expect(reopened.status(ctx, unsent.id)).rejects.toMatchObject({ code: 'gone' })
      expect(remote.statuses).toEqual([])
      expect(remote.documents.size).toBe(0)
      const next = credential(
        await reopened.execute(ctx, { action: 'retain', text: 'fresh input' }),
      )
      expect((await reopened.status(ctx, next.id)).status).toBe('ready')
      expect([...remote.documents.keys()]).toEqual([next.id])
    } finally {
      resume.resolve()
    }
  })

  it('reconciles and deletes a source with a lost acknowledgement without touching another source', async () => {
    const path = directory()
    const ctx = context()
    const remote = new RecoveryRemote()
    const retain = vi.spyOn(remote, 'retain')
    const status = vi.spyOn(remote, 'status')
    remote.receiptStatus = 'processing'
    remote.afterRetain = async () => {
      throw new ProviderError('unknown', 'lost acknowledgement')
    }
    const store = open(path, remote)
    const lost = await store.execute(ctx, { action: 'retain', text: 'original' })
    expect(lost.status).toBe('pending_verify')
    const original = credential(lost)
    const operationId = retain.mock.calls[0][3]
    remote.afterRetain = undefined
    const replacement = credential(
      await store.execute(ctx, { action: 'retain', text: 'corrected' }),
    )
    store.close()

    const reopened = open(path, remote)
    remote.receiptStatus = 'ready'
    status.mockClear()
    expect((await reopened.execute(ctx, { action: 'recall', receipt: original.id })).status).toBe(
      'ready',
    )
    expect(status).toHaveBeenCalledWith(expect.anything(), original, operationId)
    remote.records = [fact(original), { ...fact(replacement), id: 'corrected' }]
    const recalled = await reopened.execute(ctx, { action: 'recall' })
    expect(recalled.items?.map((row) => row.id)).toEqual(['corrected', 'external-fact'])
    expect((await reopened.execute(ctx, deleteRequest(original))).status).toBe('deleted')
    const remaining = await reopened.execute(ctx, { action: 'recall' })
    expect(remaining.items?.map((row) => row.id)).toEqual(['corrected'])
    expect(remote.deletes).toEqual([original])
    expect(remote.documents.get(replacement.id)).toBe(replacement.revision)
    expect(retain.mock.calls.map((call) => call[1])).toEqual([original, replacement])
  })

  it.each([
    ['unavailable', 'pending_delete'],
    ['unknown', 'pending_verify'],
    ['rejected', 'partial'],
  ] as const)('keeps a %s source deletion unconfirmed across restarts', async (fault, expected) => {
    const path = directory()
    const remote = new RecoveryRemote()
    const remove = vi.spyOn(remote, 'deleteSource')
    const status = vi.spyOn(remote, 'status')
    const ctx = context()
    const store = open(path, remote)
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'to be deleted' }))
    await store.status(ctx, source.id)
    remote.deleteError = new ProviderError(fault, 'external deletion not confirmed')
    const request = deleteRequest(source)
    const receipt = { action: 'recall', receipt: source.id } as const
    expect((await store.execute(ctx, request)).status).toBe(expected)
    expect((await store.execute(ctx, receipt)).status).toBe(expected)
    expect(remote.documents.has(source.id)).toBe(true)
    store.close()

    const reopened = open(path, remote)
    expect((await reopened.execute(context({ canWrite: false }), receipt)).status).toBe(expected)
    remote.deleteError = undefined
    expect((await reopened.execute(ctx, request)).status).toBe('deleted')
    expect(remote.documents.has(source.id)).toBe(false)
    reopened.close()

    status.mockClear()
    const confirmed = open(path, remote)
    expect((await confirmed.execute(ctx, receipt)).status).toBe('deleted')
    expect((await confirmed.execute(ctx, request)).status).toBe('deleted')
    await expect(
      confirmed.execute(ctx, deleteRequest({ ...source, revision: 'stale' })),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
    })
    expect(remove).toHaveBeenCalledTimes(2)
    expect(status).not.toHaveBeenCalled()
  })

  it('keeps the submitted source and siblings available after a record-only deletion', async () => {
    const remote = new RecoveryRemote()
    const store = open(directory(), remote)
    const ctx = context()
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'original' }))
    const item = fact(source)
    remote.records = [item, { ...item, id: 'sibling-fact' }]
    await store.execute(ctx, { action: 'recall' })
    expect(
      await store.execute(ctx, {
        action: 'memory_delete',
        scope: 'record',
        id: item.id,
        revision: item.revision,
      }),
    ).toMatchObject({ status: 'deleted' })
    expect(remote.records.map((record) => record.id)).toEqual(['sibling-fact'])
    expect(remote.deletes).toEqual([])
    expect((await store.status(ctx, source.id)).status).toBe('ready')
    expect(remote.documents.has(source.id)).toBe(true)
    expect((await store.execute(ctx, { action: 'recall' })).items?.map((row) => row.id)).toEqual([
      'sibling-fact',
    ])
    expect((await store.execute(ctx, deleteRequest(source))).status).toBe('deleted')
    expect(remote.deletes).toEqual([source])
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([])
  })

  it('only verifies a lost deletion acknowledgement when the source is no longer present', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    const ctx = context()
    const store = open(path, remote)
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'source input' }))
    await store.status(ctx, source.id, source.revision)
    remote.afterDelete = async () => {
      throw new ProviderError('unknown', 'delete receipt lost')
    }
    const request = deleteRequest(source)
    expect(await store.execute(ctx, request)).toMatchObject({ status: 'pending_verify' })
    expect(remote.documents.has(source.id)).toBe(false)
    store.close()

    const reopened = open(path, remote)
    const before = remote.statuses.length
    expect(await reopened.execute(ctx, request)).toMatchObject({ status: 'pending_verify' })
    expect(await reopened.status(ctx, source.id, source.revision)).toMatchObject({
      status: 'pending_verify',
    })
    expect(remote.statuses.slice(before)).toEqual([source])
    expect(remote.deletes).toEqual([source])
  })

  it('does not report a repeated source deletion as complete while the retain may still land', async () => {
    const remote = new RecoveryRemote()
    const store = open(directory(), remote)
    const ctx = context()
    const dispatched = Promise.withResolvers<SourceVersion>()
    const receipt = Promise.withResolvers<void>()
    remote.receiptStatus = 'processing'
    remote.afterRetain = async (source) => {
      dispatched.resolve(source)
      await receipt.promise
    }
    const retaining = store.execute(ctx, { action: 'retain', text: 'in-flight external input' })
    const source = await dispatched.promise
    const request = deleteRequest(source)
    try {
      expect((await store.execute(ctx, request)).status).toBe('pending_verify')
      expect((await store.execute(ctx, request)).status).toBe('pending_verify')
      expect(remote.deletes).toEqual([])
    } finally {
      receipt.resolve()
      await retaining
    }
    expect(await store.status(ctx, source.id)).toMatchObject({ status: 'pending_verify' })
    remote.receiptStatus = 'ready'
    expect((await store.execute(ctx, request)).status).toBe('deleted')
    expect(remote.deletes).toEqual([source])
    expect(remote.documents.has(source.id)).toBe(false)
  })

  it('reconciles a lost forget receipt only with exact proof and never repeats the PATCH', async () => {
    let now = 4_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const path = directory()
    const ctx = context()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const received = credential(await store.execute(ctx, { action: 'retain', text: 'origin' }))
    await store.status(ctx, received.id, received.revision)
    const source = { ...received, origin: 'origin-1', writer: 'writer-1', proof: 'source-proof' }
    const item = fact(source)
    remote.records = [item]
    expect((await store.execute(ctx, { action: 'recall' })).items?.[0]?.id).toBe(item.id)
    const result = await store.execute(ctx, {
      action: 'forget',
      id: item.id,
      revision: item.revision,
    })
    expect(result.status).toBe('pending_verify')
    expect(remote.forgets).toHaveLength(1)

    await store.execute(context({ binding: 'another-target' }), { action: 'recall' })
    await store.execute(context({ canWrite: false }), { action: 'recall' })
    expect(remote.proofs).toHaveLength(0)
    expect((await store.execute(ctx, { action: 'recall' })).items).toEqual([])
    await until(() => remote.proofs.length === 1)
    const reference = { id: item.id, revision: item.revision, kind: item.kind, sources: [source] }
    expect(remote.proofs).toEqual([{ tag: remote.retainedTag, reference }])
    await store.execute(ctx, { action: 'recall' })
    expect(remote.proofs).toHaveLength(1)

    store.close()
    const reopened = open(path, remote)
    remote.forgetProof = true
    now += 120_000
    await reopened.execute(ctx, { action: 'recall' })
    await until(() => remote.proofs.length === 2)
    now += 120_000
    expect((await reopened.execute(ctx, { action: 'recall' })).items).toEqual([])
    expect(remote.proofs).toHaveLength(2)
    expect(remote.forgets).toHaveLength(1)
  })

  it('keeps verifying unsettled source receipts past the former attempt limit with capped backoff', async () => {
    let now = 5_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    remote.failRetain = true
    const source = credential(
      await store.execute(ctx, { action: 'retain', text: 'unresolved input' }),
    )
    const db = openFixtureDatabase(path)
    try {
      db.prepare(
        'UPDATE sources SET verify_attempts = 25, next_ms = 0 WHERE space = ? AND id = ?',
      ).run(ctx.space, source.id)

      await store.execute(ctx, { action: 'recall' })
      await until(() => remote.statuses.length === 1)
      let row = db
        .prepare('SELECT verify_attempts, next_ms FROM sources WHERE space = ? AND id = ?')
        .get(ctx.space, source.id)
      expect(row?.verify_attempts).toBe(26)
      expect(Number(row?.next_ms) - now).toBe(60_000)

      await store.execute(ctx, { action: 'recall' })
      expect(remote.statuses).toHaveLength(1)

      now += 60_000
      await store.execute(ctx, { action: 'recall' })
      await until(() => remote.statuses.length === 2)
      row = db
        .prepare('SELECT verify_attempts, next_ms FROM sources WHERE space = ? AND id = ?')
        .get(ctx.space, source.id)
      expect(row?.verify_attempts).toBe(27)
    } finally {
      db.close()
    }
  })

  it('keeps source deletion cleanup progressing past the former attempt limit', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'to be deleted' }))
    await store.status(ctx, source.id, source.revision)
    remote.deleteError = new ProviderError('unavailable', 'unsent delete')
    expect((await store.execute(ctx, deleteRequest(source))).status).toBe('pending_delete')
    remote.deleteError = undefined

    const db = openFixtureDatabase(path)
    try {
      db.prepare(
        `UPDATE remote_ops SET attempts = 25, next_ms = 0
         WHERE space = ? AND kind = 'delete_source' AND target_id = ?`,
      ).run(ctx.space, source.id)
      await store.execute(ctx, { action: 'recall' })
      await until(() => !remote.documents.has(source.id))
      await until(
        () =>
          db
            .prepare(
              `SELECT state FROM remote_ops
               WHERE space = ? AND kind = 'delete_source' AND target_id = ?`,
            )
            .get(ctx.space, source.id)?.state === 'deleted',
      )
    } finally {
      db.close()
    }
    expect((await store.status(ctx, source.id, source.revision)).status).toBe('deleted')
  })

  it('keeps pending forget reconciliation progressing past the former attempt limit without resubmitting', async () => {
    const path = directory()
    const remote = new RecoveryRemote()
    const store = open(path, remote)
    const ctx = context()
    const source = credential(await store.execute(ctx, { action: 'retain', text: 'origin' }))
    await store.status(ctx, source.id, source.revision)
    const item = fact(source)
    remote.records = [item]
    await store.execute(ctx, { action: 'recall' })
    expect(
      (await store.execute(ctx, { action: 'forget', id: item.id, revision: item.revision })).status,
    ).toBe('pending_verify')
    expect(remote.forgets).toHaveLength(1)
    remote.forgetProof = true

    const db = openFixtureDatabase(path)
    try {
      db.prepare(
        `UPDATE remote_ops SET attempts = 25, next_ms = 0
         WHERE space = ? AND kind = 'forget_record' AND target_id = ?`,
      ).run(ctx.space, item.id)
      await store.execute(ctx, { action: 'recall' })
      await until(() => remote.proofs.length === 1)
      await until(
        () =>
          db
            .prepare(
              `SELECT 1 AS hit FROM remote_ops
               WHERE space = ? AND kind = 'forget_record' AND target_id = ?`,
            )
            .get(ctx.space, item.id) === undefined,
      )
    } finally {
      db.close()
    }
    expect(remote.forgets).toHaveLength(1)
    expect((await store.status(ctx, item.id, item.revision)).status).toBe('forgotten')
  })
})
