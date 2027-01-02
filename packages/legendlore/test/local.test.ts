import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, assert, describe, expect, it, vi } from 'vitest'

import { MemoryError } from '#legendlore/common/errors'
import { memorySpace } from '#legendlore/common/spaces'
import { createMemoryService } from '#legendlore/factory'

import type { MemoryItem, MemoryResult, MemoryService } from '#legendlore/common/memory'
import type { LegendContext } from '#legendlore/common/types'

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
  const directory = mkdtempSync(join(tmpdir(), 'legend-local-'))
  directories.push(directory)
  return directory
}

function open(directory: string): MemoryService {
  const store = createMemoryService(directory, { provider: 'local' })
  stores.push(store)
  return store
}

function context(overrides: Partial<LegendContext> = {}): LegendContext {
  return {
    space: 'project:/github.com/team/app',
    binding: 'binding-local',
    canWrite: true,
    signal: new AbortController().signal,
    check: () => {},
    verify: async () => {},
    ...overrides,
  }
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
  assert.isDefined(file, 'expected a local LegendLore database')
  return join(directory, file)
}

function recalledItem(result: MemoryResult, id?: string): MemoryItem {
  const item = id === undefined ? result.items?.[0] : result.items?.find((entry) => entry.id === id)
  if (item === undefined) throw new Error('expected a recalled local item')
  return item
}

function savedCredential(result: { id?: string; revision?: string }): {
  id: string
  revision: string
} {
  if (
    result.id === undefined ||
    result.id.length === 0 ||
    result.revision === undefined ||
    result.revision.length === 0
  ) {
    throw new Error('expected saved id and revision')
  }
  return { id: result.id, revision: result.revision }
}

describe('local multi-tag storage and ownership', () => {
  it('stores one body with tag associations and applies any/all scope without duplicates', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const project = 'project:/github.com/team/app'
    const other = 'project:/github.com/team/other'
    const fullSpace = memorySpace([project, 'global', 'node:dev'])
    const saved = savedCredential(
      await store.execute(context({ space: fullSpace }), {
        action: 'retain',
        text: 'shared build cache note',
      }),
    )

    for (const space of ['global', 'node:dev', project]) {
      // oxlint-disable-next-line no-await-in-loop -- Each scope read is independent evidence.
      const found = await store.execute(context({ space, canWrite: false }), {
        action: 'recall',
        query: 'build cache',
      })
      expect(found.items?.map((item) => item.id)).toEqual([saved.id])
    }

    const selected = memorySpace([project, 'global'])
    const any = await store.execute(context({ space: selected, canWrite: false }), {
      action: 'recall',
      query: 'build cache',
      match: 'any',
    })
    expect(any.items?.map((item) => item.id)).toEqual([saved.id])
    const all = await store.execute(context({ space: selected, canWrite: false }), {
      action: 'recall',
      query: 'build cache',
      match: 'all',
    })
    expect(all.items?.map((item) => item.id)).toEqual([saved.id])

    const union = memorySpace([project, other])
    expect(
      (
        await store.execute(context({ space: union, canWrite: false }), {
          action: 'recall',
          query: 'build cache',
          match: 'any',
        })
      ).items?.map((item) => item.id),
    ).toEqual([saved.id])
    expect(
      (
        await store.execute(context({ space: union, canWrite: false }), {
          action: 'recall',
          query: 'build cache',
          match: 'all',
        })
      ).items,
    ).toEqual([])

    const db = new DatabaseSync(databaseFile(directory))
    try {
      expect(db.prepare('SELECT count(*) AS count FROM records').get()?.count).toBe(1)
      expect(
        db.prepare('SELECT count(*) AS count FROM record_tags WHERE record_id = ?').get(saved.id)
          ?.count,
      ).toBe(3)
    } finally {
      db.close()
    }
  })

  it('restricts actions and mutations to the exact full space and clears index on lifecycle changes', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const project = 'project:/github.com/team/app'
    const fullSpace = memorySpace([project, 'global'])
    const full = context({ space: fullSpace })
    const projectOnly = context({ space: project })
    const saved = savedCredential(
      await store.execute(full, { action: 'retain', text: 'oldtoken first body' }),
    )

    const partial = await store.execute(projectOnly, { action: 'recall', query: 'oldtoken' })
    expect(partial.items).toMatchObject([{ id: saved.id, actions: [] }])
    const partialItem = recalledItem(partial, saved.id)
    expect(store.current(project, partialItem)).toBe(true)
    expect(store.current('project:/github.com/team/other', partialItem)).toBe(false)
    const owned = await store.execute(full, { action: 'recall', query: 'oldtoken' })
    const ownedItem = recalledItem(owned, saved.id)
    expect(ownedItem.actions).toEqual(['memory_edit', 'forget', 'memory_delete'])
    await expectCode(store.status(projectOnly, saved.id, saved.revision), 'gone')
    const readOnly = await store.execute(context({ space: fullSpace, canWrite: false }), {
      action: 'recall',
      query: 'oldtoken',
    })
    expect(readOnly.items?.[0]?.actions).toEqual([])

    await expectCode(
      store.execute(projectOnly, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'hijack body',
      }),
      'gone',
    )
    await expectCode(
      store.execute(projectOnly, {
        action: 'forget',
        id: saved.id,
        revision: saved.revision,
      }),
      'gone',
    )
    await expectCode(
      store.execute(projectOnly, {
        action: 'memory_delete',
        id: saved.id,
        revision: saved.revision,
        scope: 'record',
      }),
      'gone',
    )
    expect((await store.execute(full, { action: 'recall', query: 'oldtoken' })).items).toHaveLength(
      1,
    )
    expect((await store.execute(full, { action: 'recall', query: 'hijack' })).items).toEqual([])

    const edited = savedCredential(
      await store.execute(full, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'newtoken second body',
      }),
    )
    await expectCode(
      store.execute(full, {
        action: 'memory_edit',
        id: saved.id,
        revision: saved.revision,
        text: 'stale body',
      }),
      'precondition_failed',
    )
    expect((await store.execute(full, { action: 'recall', query: 'oldtoken' })).items).toEqual([])
    expect(store.current(fullSpace, ownedItem)).toBe(false)
    expect(
      (await store.execute(full, { action: 'recall', query: 'newtoken' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([saved.id])

    await store.execute(full, {
      action: 'forget',
      id: saved.id,
      revision: edited.revision,
    })
    expect((await store.execute(full, { action: 'recall', query: 'newtoken' })).items).toEqual([])
    expect((await store.execute(full, { action: 'recall' })).items).toEqual([])

    await store.execute(full, {
      action: 'memory_delete',
      id: saved.id,
      revision: edited.revision,
      scope: 'record',
    })
    expect((await store.execute(full, { action: 'recall' })).items).toEqual([])
    expect(await store.status(full, saved.id, edited.revision)).toMatchObject({
      source: 'local',
      status: 'deleted',
    })
    await expectCode(
      store.execute(full, {
        action: 'memory_delete',
        id: saved.id,
        revision: edited.revision,
        scope: 'record',
      }),
      'gone',
    )

    const db = new DatabaseSync(databaseFile(directory))
    try {
      expect(db.prepare('SELECT text FROM records WHERE id = ?').get(saved.id)?.text).toBe('')
      expect(db.prepare('SELECT count(*) AS count FROM local_fts').get()?.count).toBe(0)
    } finally {
      db.close()
    }
  })
})

describe('local indexed search', () => {
  it('searches Chinese, code identifiers and paths with phrase and coverage priority', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context({ space: 'global' })
    const phraseDoc = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: '使用 pnpm 构建项目，构建缓存位于 dist',
      }),
    )
    const splitDoc = savedCredential(
      await store.execute(ctx, { action: 'retain', text: '构建 缓存 说明文档' }),
    )
    const identifier = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'build_cache is ready' }),
    )
    await store.execute(ctx, { action: 'retain', text: 'this is about rebuilding the cache' })
    const pathDoc = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: 'open src/providers/local/search.ts and result_unavailable',
      }),
    )
    const violet = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'violet orchard' }),
    )

    const chinese = await store.execute(ctx, { action: 'recall', query: '构建' })
    expect(chinese.items?.map((item) => item.id)).toEqual(
      expect.arrayContaining([phraseDoc.id, splitDoc.id]),
    )
    expect(chinese.items?.map((item) => item.id)).not.toContain(identifier.id)

    const phrase = await store.execute(ctx, { action: 'recall', query: '构建缓存' })
    expect(phrase.items?.[0]?.id).toBe(phraseDoc.id)
    expect(phrase.items?.map((item) => item.id)).toContain(splitDoc.id)

    const build = await store.execute(ctx, { action: 'recall', query: 'build' })
    expect(build.items?.map((item) => item.id)).toEqual([identifier.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'build_cache' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([identifier.id])
    expect((await store.execute(ctx, { action: 'recall', query: 'is' })).items).toEqual([])
    expect((await store.execute(ctx, { action: 'recall', query: 'the' })).items).toEqual([])

    expect(
      (await store.execute(ctx, { action: 'recall', query: 'result_unavailable' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([pathDoc.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'providers/local' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([pathDoc.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'search.ts' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([pathDoc.id])

    const segmented = await store.execute(ctx, { action: 'recall', query: '帮我检查构建缓存' })
    expect(segmented.items?.map((item) => item.id)).toEqual(
      expect.arrayContaining([phraseDoc.id, splitDoc.id]),
    )

    const prefix = Array.from({ length: 40 }, (_, index) => `term${index}`).join(' ')
    expect(
      (
        await store.execute(ctx, { action: 'recall', query: `${prefix} violet orchard` })
      ).items?.map((item) => item.id),
    ).toEqual([violet.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: `${prefix} violet` })).items,
    ).toEqual([])

    store.close()
    const reopened = open(directory)
    expect(
      (await reopened.execute(ctx, { action: 'recall', query: '构建缓存' })).items?.[0]?.id,
    ).toBe(phraseDoc.id)
  })

  it('keeps recent ordering stable across reopen and filters scope before limit', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const fixed = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixed)
    const global = context({ space: 'global' })
    const other = context({ space: 'project:/github.com/team/other' })
    const sharedSpace = memorySpace(['global', 'project:/github.com/team/other'])
    const shared = savedCredential(
      await store.execute(context({ space: sharedSpace }), {
        action: 'retain',
        text: 'shared keyword body',
      }),
    )
    await store.execute(other, { action: 'retain', text: 'newer keyword other one' })
    await store.execute(other, { action: 'retain', text: 'newer keyword other two' })
    await store.execute(other, { action: 'retain', text: 'newer keyword other three' })

    const recent = await store.execute(global, { action: 'recall', limit: 1 })
    expect(recent.items?.map((item) => item.id)).toEqual([shared.id])
    const searched = await store.execute(global, { action: 'recall', query: 'keyword', limit: 1 })
    expect(searched.items?.map((item) => item.id)).toEqual([shared.id])

    const second = savedCredential(
      await store.execute(global, { action: 'retain', text: 'global second record' }),
    )
    expect(
      (await store.execute(global, { action: 'recall' })).items?.map((item) => item.id),
    ).toEqual([second.id, shared.id])
    store.close()
    const reopened = open(directory)
    expect(
      (await reopened.execute(global, { action: 'recall' })).items?.map((item) => item.id),
    ).toEqual([second.id, shared.id])
  })
})

describe('local legacy database migration', () => {
  it('upgrades single-space rows in place, preserves state, and never guesses opaque spaces', async () => {
    const directory = tempDirectory()
    const file = join(directory, 'legend-local.sqlite')
    const project = 'project:/github.com/team/app'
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
        INSERT INTO meta (key, value) VALUES ('generation', '0'), ('seq', '3');
      `)
      const insert = raw.prepare(
        `INSERT INTO records (
           id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback,
           remote_status
         ) VALUES (?, ?, 'legacy-binding', ?, ?, ?, ?, ?, NULL, ?, 1, 'local')`,
      )
      insert.run(
        'legacy-active',
        project,
        'legacy-rev-active',
        'LEGACY build_cache 构建缓存',
        '2026-01-01T00:00:01.000Z',
        1_000,
        1,
        'active',
      )
      insert.run(
        'legacy-forgotten',
        project,
        'legacy-rev-forgotten',
        'LEGACY_FORGOTTEN_SECRET',
        '2026-01-01T00:00:00.000Z',
        900,
        2,
        'forgotten',
      )
      insert.run(
        'legacy-opaque',
        'ws:old-project',
        'legacy-rev-opaque',
        'opaque legacy body',
        '2026-01-01T00:00:02.000Z',
        1_100,
        3,
        'active',
      )
    } finally {
      raw.close()
    }

    const store = open(directory)
    const projectCtx = context({ space: project })
    const recent = await store.execute(projectCtx, { action: 'recall' })
    expect(recent.items?.map((item) => item.id)).toEqual(['legacy-active'])
    expect(recent.items?.[0]).toMatchObject({
      id: 'legacy-active',
      revision: 'legacy-rev-active',
      text: 'LEGACY build_cache 构建缓存',
    })
    expect(
      (await store.execute(projectCtx, { action: 'recall', query: 'build_cache' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual(['legacy-active'])
    expect(
      (await store.execute(projectCtx, { action: 'recall', query: 'FORGOTTEN_SECRET' })).items,
    ).toEqual([])
    expect(
      await store.status(projectCtx, 'legacy-forgotten', 'legacy-rev-forgotten'),
    ).toMatchObject({
      source: 'local',
      status: 'forgotten',
    })

    const opaque = await store.execute(context({ space: 'ws:old-project' }), {
      action: 'recall',
    })
    expect(opaque.items?.map((item) => item.id)).toEqual(['legacy-opaque'])

    const edited = savedCredential(
      await store.execute(projectCtx, {
        action: 'memory_edit',
        id: 'legacy-active',
        revision: 'legacy-rev-active',
        text: 'LEGACY updated 构建缓存',
      }),
    )
    expect(
      (await store.execute(projectCtx, { action: 'recall', query: 'build_cache' })).items,
    ).toEqual([])
    expect(
      (await store.execute(projectCtx, { action: 'recall', query: 'updated' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual(['legacy-active'])
    store.close()

    const reopened = open(directory)
    expect(
      (await reopened.execute(projectCtx, { action: 'recall', query: 'updated' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual(['legacy-active'])
    expect(
      (await reopened.execute(projectCtx, { action: 'recall', query: 'build_cache' })).items,
    ).toEqual([])
    await reopened.execute(projectCtx, {
      action: 'memory_delete',
      id: 'legacy-active',
      revision: edited.revision,
      scope: 'record',
    })
    expect((await reopened.execute(projectCtx, { action: 'recall' })).items).toEqual([])
    const scrubbed = new DatabaseSync(file)
    try {
      expect(
        scrubbed.prepare('SELECT text FROM records WHERE id = ?').get('legacy-active')?.text,
      ).toBe('')
      expect(
        scrubbed.prepare('SELECT text FROM records WHERE id = ?').get('legacy-forgotten')?.text,
      ).toBe('LEGACY_FORGOTTEN_SECRET')
    } finally {
      scrubbed.close()
    }
  })

  it('keeps a legacy literal JSON-like space isolated from canonical scopes', async () => {
    const directory = tempDirectory()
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
          `INSERT INTO records (
             id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback,
             remote_status
           ) VALUES (?, ?, 'legacy-binding', ?, ?, ?, 1000, 1, NULL, 'active', 1, 'local')`,
        )
        .run(
          'legacy-json',
          '["global"]',
          'legacy-json-revision',
          'legacy literal json body',
          '2026-01-01T00:00:01.000Z',
        )
      raw
        .prepare(
          `INSERT INTO records (
             id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback,
             remote_status
           ) VALUES (?, ?, 'legacy-binding', ?, ?, ?, 1001, 2, NULL, 'active', 1, 'local')`,
        )
        .run(
          'legacy-json-multi',
          '["global","project:/github.com/team/app"]',
          'legacy-json-multi-revision',
          'legacy json multi collision body',
          '2026-01-01T00:00:02.000Z',
        )
    } finally {
      raw.close()
    }

    const store = open(directory)
    const global = context({ space: 'global' })
    expect((await store.execute(global, { action: 'recall' })).items).toEqual([])
    const canonicalMulti = memorySpace(['global', 'project:/github.com/team/app'])
    const multiCtx = context({ space: canonicalMulti })
    expect((await store.execute(multiCtx, { action: 'recall' })).items).toEqual([])
    expect((await store.execute(multiCtx, { action: 'recall', match: 'any' })).items).toEqual([])
    expect((await store.execute(multiCtx, { action: 'recall', match: 'all' })).items).toEqual([])
    await expectCode(
      store.status(multiCtx, 'legacy-json-multi', 'legacy-json-multi-revision'),
      'gone',
    )
    await expectCode(
      store.execute(multiCtx, {
        action: 'memory_edit',
        id: 'legacy-json-multi',
        revision: 'legacy-json-multi-revision',
        text: 'hijack multi',
      }),
      'gone',
    )
    expect(
      (await store.execute(context({ space: '["global"]' }), { action: 'recall' })).items,
    ).toEqual([])
    await expectCode(store.status(global, 'legacy-json', 'legacy-json-revision'), 'gone')
    await expectCode(
      store.status(context({ space: '["global"]' }), 'legacy-json', 'legacy-json-revision'),
      'gone',
    )
    await expectCode(
      store.execute(context({ space: '["global"]' }), {
        action: 'memory_edit',
        id: 'legacy-json',
        revision: 'legacy-json-revision',
        text: 'hijack',
      }),
      'gone',
    )
    const added = savedCredential(
      await store.execute(global, { action: 'retain', text: 'new canonical global body' }),
    )
    expect(
      (await store.execute(global, { action: 'recall' })).items?.map((item) => item.id),
    ).toEqual([added.id])

    const db = new DatabaseSync(file)
    try {
      const row = db
        .prepare('SELECT id, space, revision, state, text FROM records WHERE id = ?')
        .get('legacy-json')
      expect(row).toMatchObject({
        id: 'legacy-json',
        revision: 'legacy-json-revision',
        state: 'active',
        text: 'legacy literal json body',
      })
      expect(String(row?.space)).toMatch(/^!legacy:/u)
      expect(
        db.prepare('SELECT tag FROM record_tags WHERE record_id = ?').get('legacy-json')?.tag,
      ).toBe('["global"]')
      expect(
        db.prepare('SELECT tag FROM record_tags WHERE record_id = ?').get('legacy-json-multi')?.tag,
      ).toBe('["global","project:/github.com/team/app"]')
      const multiRow = db
        .prepare('SELECT id, space, revision, state, text FROM records WHERE id = ?')
        .get('legacy-json-multi')
      expect(multiRow).toMatchObject({
        id: 'legacy-json-multi',
        revision: 'legacy-json-multi-revision',
        state: 'active',
        text: 'legacy json multi collision body',
      })
      expect(String(multiRow?.space)).toMatch(/^!legacy:/u)
    } finally {
      db.close()
    }
  })
})

describe('local search edge cases', () => {
  it('matches leading-slash paths, command flags and non-BMP Han codepoints', async () => {
    const store = open(tempDirectory())
    const ctx = context({ space: 'global' })
    const cache = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'where is /tmp/cache' }),
    )
    await store.execute(ctx, { action: 'retain', text: 'where is /tmp/other' })
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'where is /tmp/cache' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([cache.id])

    const flags = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: 'run --dry-run --offline --quiet --force deploy',
      }),
    )
    const quietOnly = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'only --quiet flag' }),
    )
    const flagResult = await store.execute(ctx, {
      action: 'recall',
      query: '--dry-run --offline --quiet --force',
    })
    expect(flagResult.items?.[0]?.id).toBe(flags.id)
    expect(flagResult.items?.map((item) => item.id)).not.toContain(quietOnly.id)

    const unicode = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'unicode 𠮷田𠮷野 path' }),
    )
    expect(
      (await store.execute(ctx, { action: 'recall', query: '𠮷田𠮷野' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([unicode.id])
    expect(
      (await store.execute(ctx, { action: 'recall', query: '𠮷' })).items?.map((item) => item.id),
    ).toEqual([unicode.id])
    expect((await store.execute(ctx, { action: 'recall', query: '吉田吉野' })).items).toEqual([])
  })

  it('indexes long paths linearly and answers 500+ clause queries through json_each', async () => {
    const directory = tempDirectory()
    const store = open(directory)
    const ctx = context({ space: 'global' })
    const segments = Array.from({ length: 300 }, (_, index) => `seg${index}`)
    const pathDoc = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: `open src/${segments.join('/')}/file.ts for details`,
      }),
    )
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'seg250/seg251' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([pathDoc.id])

    const db = new DatabaseSync(databaseFile(directory))
    try {
      const row = db
        .prepare(
          `SELECT f.terms AS terms, f.phrase AS phrase
           FROM local_fts f JOIN records r ON r.rowid = f.rowid WHERE r.id = ?`,
        )
        .get(pathDoc.id)
      const termCount = String(row?.terms ?? '')
        .split(' ')
        .filter((token) => token.length > 0).length
      const phraseCount = String(row?.phrase ?? '')
        .split(' ')
        .filter((token) => token.length > 0).length
      expect(termCount).toBeLessThan(4 * segments.length + 20)
      expect(phraseCount).toBeLessThan(6 * segments.length + 20)
    } finally {
      db.close()
    }

    const filler = Array.from({ length: 520 }, (_, index) => `filler${index}`).join(' ')
    const target = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'omega sigma target body' }),
    )
    expect(
      (
        await store.execute(ctx, { action: 'recall', query: `${filler} omega sigma`, limit: 5 })
      ).items?.map((item) => item.id),
    ).toContain(target.id)
    expect(
      (await store.execute(ctx, { action: 'recall', query: `${filler} omega` })).items,
    ).toEqual([])
  })

  it('orders exact phrase above coverage above BM25 relevance', async () => {
    const store = open(tempDirectory())
    const ctx = context({ space: 'global' })
    const exactPhrase = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: `red blue ${Array.from({ length: 100 }, () => 'pad').join(' ')}`,
      }),
    )
    const repeated = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'blue blue red red' }),
    )
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'red blue' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([exactPhrase.id, repeated.id])

    const highCoverage = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'alpha beta' }),
    )
    const lowCoverage = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: Array.from({ length: 20 }, () => 'alpha').join(' '),
      }),
    )
    const exactThree = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'alpha beta gamma' }),
    )
    expect(
      (await store.execute(ctx, { action: 'recall', query: 'alpha beta gamma' })).items?.map(
        (item) => item.id,
      ),
    ).toEqual([exactThree.id, highCoverage.id, lowCoverage.id])

    const termFrequency = savedCredential(
      await store.execute(ctx, { action: 'retain', text: 'delta delta delta' }),
    )
    const newerLong = savedCredential(
      await store.execute(ctx, {
        action: 'retain',
        text: `delta ${Array.from({ length: 100 }, () => 'pad').join(' ')}`,
      }),
    )
    expect(newerLong.id).not.toBe(termFrequency.id)
    expect((await store.execute(ctx, { action: 'recall', query: 'delta' })).items?.[0]?.id).toBe(
      termFrequency.id,
    )
  })
})
