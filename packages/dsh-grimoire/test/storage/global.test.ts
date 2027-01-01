import { GLOBAL_AGENTS_PATH, GLOBAL_BODY_MAX_BYTES, GLOBAL_REMOVE_MAX_KEYS } from 'arcanist'
import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import {
  DomainGlobalStore,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_FILES_TABLE,
  MemoryGlobalStore,
  ensureStorageDomains,
  storageGlobalPort,
  storageGlobalStore,
} from '#dsh-grimoire/storage/global'

import type { GlobalStore, GlobalTableLike } from '#dsh-grimoire/storage/global'

/** One table over a plain record map, shaped like the domain's KV handle. */
function tableOf(records: Map<string, unknown>): GlobalTableLike {
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    put: async (key, value) => {
      records.set(key, value)
    },
    delete: async (key) => records.delete(key),
    deleteMany: async (keys) => {
      let count = 0
      for (const key of new Set(keys)) {
        if (records.delete(key)) count += 1
      }
      return count
    },
  }
}

/** A plugin context whose `storageDomain` facility holds one open domain. */
function contextWith(table: GlobalTableLike | undefined): unknown {
  return {
    get: (service: string) => {
      if (service !== 'storageDomain') return undefined
      return {
        get: (domain: string) =>
          domain === GLOBAL_FILES_DOMAIN ? { table: () => table } : undefined,
      }
    },
  }
}

/** Run a call that must fail and return its error for inspection. */
function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

/** Open the domain-backed store over one table as the runtime seam does. */
function openGlobalStore(table: GlobalTableLike): GlobalStore {
  const store = storageGlobalStore(contextWith(table))
  if (store === undefined) throw new Error('expected an open global store')
  return store
}

/** Await a write that must fail and return its error for inspection. */
async function failureOf(write: Promise<unknown>): Promise<unknown> {
  return write.then(
    () => {
      throw new Error('expected the write to fail')
    },
    (error: unknown) => error,
  )
}

async function exerciseSkillBudget(name: string, store: GlobalStore): Promise<void> {
  for (let index = 0; index < GLOBAL_REMOVE_MAX_KEYS; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each part must count against the ordered skill budget
    await store.write(`skills/report/part${String(index)}.md`, 'x')
  }
  const extra = await failureOf(store.write('skills/report/extra.md', 'y'))
  expect(extra, name).toMatchObject({
    code: 'path_invalid',
    data: { reason: 'too_many_entries' },
  })
  const overwrite = await store.write('skills/report/part0.md', 'updated')
  expect(overwrite.body, name).toBe('updated')
  expect((await store.list('skills/report/')).length, name).toBe(GLOBAL_REMOVE_MAX_KEYS)
}

async function exerciseSkillRemoval(name: string, store: GlobalStore): Promise<void> {
  const missing = await failureOf(
    store.removeUnit('skills/report', {
      versions: { 'skills/report/SKILL.md': '5' },
    }),
  )
  expect(missing, name).toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'not_observed', path: 'skills/report/references/guide.md' },
  })
  expect((await store.list('skills/report/')).length, name).toBe(2)

  const stale = await failureOf(
    store.removeUnit('skills/report', {
      versions: {
        'skills/report/SKILL.md': '5',
        'skills/report/references/guide.md': '4',
      },
    }),
  )
  expect(stale, name).toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_version' },
  })
  expect((await store.list('skills/report/')).length, name).toBe(2)

  const directManifest = await failureOf(store.removeUnit('skills/report/SKILL.md'))
  expect(directManifest, name).toMatchObject({ code: 'path_invalid' })
  expect((await store.list('skills/report/')).length, name).toBe(2)

  await store.removeUnit('skills/report', {
    versions: {
      'skills/report/SKILL.md': '5',
      'skills/report/references/guide.md': '6',
    },
  })
  expect(await store.list('skills/report/'), name).toEqual([])
  expect(await store.list('skills/'), name).toEqual([
    { path: 'skills/report-extra/SKILL.md', bytes: 7, version: '8' },
  ])
}

/**
 * The global store: both implementations, the domain opener, the core port, and
 * the structural seam that finds an open `grimoire_files` domain.
 *
 * The seam is the part worth pinning down: this package resolves dsh's
 * storage-domain facility through `ctx.get` and never imports it, so the tests
 * drive exactly the shape the runtime advertises — a facility with `get`, an
 * open domain with `table`, and a KV table with synchronous `get`/`entries`.
 * Everything a deployment cannot provide resolves to "no store", which the read
 * view turns into `storage_unavailable`; nothing here ever answers from a local
 * file or an in-memory shadow.
 */
describe('memory global store', () => {
  it('lists and reads the seeded files by byte length and version', async () => {
    const store = new MemoryGlobalStore([
      { path: 'skills/report/SKILL.md', body: '报告\n', updatedAt: 200 },
      { path: GLOBAL_AGENTS_PATH, body: '# rules\n', updatedAt: 100 },
    ])

    expect(await store.list('')).toEqual([
      { path: GLOBAL_AGENTS_PATH, bytes: 8, version: '100' },
      { path: 'skills/report/SKILL.md', bytes: 7, version: '200' },
    ])
    expect(await store.list('skills/')).toEqual([
      { path: 'skills/report/SKILL.md', bytes: 7, version: '200' },
    ])
    expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual({ body: '# rules\n', version: '100' })
    expect(await store.read('notes.md')).toBeUndefined()
  })

  it('refuses to seed a path the domain would not store', () => {
    const store = new MemoryGlobalStore()
    expect(thrown(() => store.put('notes.md', 'body'))).toMatchObject({ code: 'path_invalid' })
    expect(thrown(() => store.put('skills/Bad/SKILL.md', 'body'))).toMatchObject({
      code: 'path_invalid',
    })
  })

  it('writes and removes', async () => {
    const store = new MemoryGlobalStore([{ path: GLOBAL_AGENTS_PATH, body: 'old\n', updatedAt: 5 }])
    const written = await store.write(GLOBAL_AGENTS_PATH, 'new\n')
    expect(written.body).toBe('new\n')
    expect(Number(written.version)).toBeGreaterThan(5)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(true)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(false)
  })

  it('stores commands and nested skill attachments', async () => {
    const store = new MemoryGlobalStore()
    const command = await store.write('commands/review.md', 'review $ARGUMENTS')
    const attachment = await store.write('skills/report/references/guide.md', 'guide')
    expect(await store.list('')).toEqual([
      { path: 'commands/review.md', bytes: 17, version: command.version },
      { path: 'skills/report/references/guide.md', bytes: 5, version: attachment.version },
    ])
    expect(await store.read('skills/report/references/guide.md')).toEqual(attachment)
    expect(await store.removeUnit('commands/review.md')).toBeUndefined()
    expect(await store.read('commands/review.md')).toBeUndefined()
  })
})

describe('domain global store', () => {
  const records = new Map<string, unknown>([
    [GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 5 }],
    ['notes.md', { body: 'junk', updatedAt: 6 }],
    ['skills/x/SKILL.md', { body: 'x', updatedAt: 7 }],
    ['skills/y/SKILL.md', 'not a record'],
  ])
  const store = new DomainGlobalStore(tableOf(records))

  it('lists only whitelisted, readable records, in path order', async () => {
    expect(await store.list('')).toEqual([
      { path: GLOBAL_AGENTS_PATH, bytes: 8, version: '5' },
      { path: 'skills/x/SKILL.md', bytes: 1, version: '7' },
    ])
  })

  it('reports the stored version and treats an absent key as absent', async () => {
    expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual({ body: '# rules\n', version: '5' })
    expect(await store.read('skills/z/SKILL.md')).toBeUndefined()
    // Whitelist first: a non-global path never reaches the table.
    expect(await store.read('notes.md')).toBeUndefined()
  })

  it('raises a corrupt record instead of calling it missing', async () => {
    const corrupt = await store.read('skills/y/SKILL.md').catch((error: unknown) => error)
    expect(corrupt).toMatchObject({ code: 'upstream_error' })
    expect(corrupt).toHaveProperty('message', expect.stringContaining('skills/y/SKILL.md'))
  })
})

describe('storage domain seam', () => {
  it('resolves an open domain through the context, without an import', async () => {
    const store = storageGlobalStore(
      contextWith(tableOf(new Map([[GLOBAL_AGENTS_PATH, { body: 'rules', updatedAt: 1 }]]))),
    )
    expect(store).toBeDefined()
    expect(await store?.read(GLOBAL_AGENTS_PATH)).toEqual({ body: 'rules', version: '1' })
  })

  it('asks for exactly the contracted service, domain and table', () => {
    const asked: string[] = []
    const table = tableOf(new Map())
    const ctx = {
      get: (service: string) => {
        asked.push(service)
        return {
          get: (domain: string) => {
            asked.push(domain)
            return {
              table: (name: string) => {
                asked.push(name)
                return table
              },
            }
          },
        }
      },
    }

    expect(storageGlobalStore(ctx)).toBeDefined()
    expect(asked).toEqual(['storageDomain', GLOBAL_FILES_DOMAIN, GLOBAL_FILES_TABLE])
  })

  it('reports no store when the deployment cannot provide one', () => {
    const throwing = {
      get: () => {
        throw new Error('fiber is not active')
      },
    }
    expect(storageGlobalStore(undefined)).toBeUndefined()
    expect(storageGlobalStore(null)).toBeUndefined()
    expect(storageGlobalStore({})).toBeUndefined()
    expect(storageGlobalStore({ get: undefined })).toBeUndefined()
    expect(storageGlobalStore(throwing)).toBeUndefined()
    // Facility present, domain not open.
    expect(storageGlobalStore({ get: () => ({ get: () => undefined }) })).toBeUndefined()
    // Domain present, table missing or not a table handle.
    expect(storageGlobalStore({ get: () => ({ get: () => ({}) }) })).toBeUndefined()
    expect(storageGlobalStore(contextWith(undefined))).toBeUndefined()
    expect(
      storageGlobalStore({ get: () => ({ get: () => ({ table: () => ({ get: () => 1 }) }) }) }),
    ).toBeUndefined()
  })
})

describe('global writes', () => {
  const records = new Map<string, unknown>([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])

  it('writes, reports the produced version, and removes', async () => {
    const store = new DomainGlobalStore(tableOf(records))
    const written = await store.write(GLOBAL_AGENTS_PATH, 'new\n')
    expect(written.body).toBe('new\n')
    // The stamp is the version, and it must move even within one millisecond.
    expect(Number(written.version)).toBeGreaterThan(5)
    expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual(written)

    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(true)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(false)
    expect(await store.read(GLOBAL_AGENTS_PATH)).toBeUndefined()
  })

  it('writes a new key unconditionally', async () => {
    const store = new DomainGlobalStore(tableOf(new Map()))
    const created = await store.write('skills/report/SKILL.md', 'body\n')
    expect(created.body).toBe('body\n')
    expect(await store.read('skills/report/SKILL.md')).toEqual(created)
  })

  it('refuses a body past the cap and a path outside the whitelist', async () => {
    const store = new DomainGlobalStore(tableOf(new Map()))
    const tooLarge = await store
      .write(GLOBAL_AGENTS_PATH, 'x'.repeat(GLOBAL_BODY_MAX_BYTES + 1))
      .catch((error: unknown) => error)
    expect(tooLarge).toMatchObject({ code: 'path_invalid' })
    if (!(tooLarge instanceof SigilError)) {
      throw new Error('expected the oversize refusal to be a SigilError')
    }
    expect(tooLarge.data).toMatchObject({ reason: 'body_too_large' })

    const outside = await store.write('notes.md', 'body').catch((error: unknown) => error)
    expect(outside).toMatchObject({ code: 'path_invalid' })
    expect(records.has('notes.md')).toBe(false)
  })

  it('serializes concurrent writes in call order', async () => {
    const store = new DomainGlobalStore(
      tableOf(new Map([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])),
    )
    const results = await Promise.allSettled([
      store.write(GLOBAL_AGENTS_PATH, 'a\n'),
      store.write(GLOBAL_AGENTS_PATH, 'b\n'),
    ])
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
    expect(await store.read(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'b\n' })
  })
})

describe('global version guards', () => {
  const freshStores: readonly [string, () => GlobalStore][] = [
    ['memory', () => new MemoryGlobalStore()],
    ['domain', () => new DomainGlobalStore(tableOf(new Map()))],
  ]
  for (const [name, makeStore] of freshStores) {
    it(`enforces create-only and expected-version guards on the ${name} store`, async () => {
      const store = makeStore()
      const created = await store.write(GLOBAL_AGENTS_PATH, 'first\n', null)
      expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual(created)

      const already = await failureOf(store.write(GLOBAL_AGENTS_PATH, 'again\n', null))
      expect(already).toBeInstanceOf(SigilError)
      expect(already).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'already_exists' },
      })
      expect((await store.read(GLOBAL_AGENTS_PATH))?.body).toBe('first\n')

      const updated = await store.write(GLOBAL_AGENTS_PATH, 'second\n', created.version)
      expect(updated.body).toBe('second\n')
      expect(updated.version).not.toBe(created.version)

      const stale = await failureOf(store.write(GLOBAL_AGENTS_PATH, 'third\n', created.version))
      expect(stale).toBeInstanceOf(SigilError)
      expect(stale).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_version' },
      })
      expect((await store.read(GLOBAL_AGENTS_PATH))?.body).toBe('second\n')

      const absent = await failureOf(
        store.write('skills/report/SKILL.md', 'body\n', created.version),
      )
      expect(absent).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_version' },
      })
      expect(await store.read('skills/report/SKILL.md')).toBeUndefined()

      const unconditional = await store.write(GLOBAL_AGENTS_PATH, 'fourth\n')
      expect(unconditional.body).toBe('fourth\n')
    })
  }

  it('checks a queued removal against an earlier write on the same table', async () => {
    const table = tableOf(new Map([[GLOBAL_AGENTS_PATH, { body: 'seed', updatedAt: 5 }]]))
    const writer = new DomainGlobalStore(table)
    const remover = new DomainGlobalStore(table)
    const written = writer.write(GLOBAL_AGENTS_PATH, 'replacement', '5')
    const stale = failureOf(remover.remove(GLOBAL_AGENTS_PATH, '5'))
    const replacement = await written
    expect(await stale).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(await remover.read(GLOBAL_AGENTS_PATH)).toEqual(replacement)
    expect(await remover.remove(GLOBAL_AGENTS_PATH, replacement.version)).toBe(true)
    expect(await remover.read(GLOBAL_AGENTS_PATH)).toBeUndefined()
  })

  it('lets only one concurrent guarded writer win on the memory store', async () => {
    const store = new MemoryGlobalStore([
      { path: GLOBAL_AGENTS_PATH, body: 'seed\n', updatedAt: 5 },
    ])
    const results = await Promise.allSettled([
      store.write(GLOBAL_AGENTS_PATH, 'a\n', '5'),
      store.write(GLOBAL_AGENTS_PATH, 'b\n', '5'),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    const loser = results[1]
    expect(loser?.status === 'rejected' ? loser.reason : undefined).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(await store.read(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'a\n' })
  })

  it('shares one chain across stores opened over the same domain table', async () => {
    const records = new Map<string, unknown>([
      [GLOBAL_AGENTS_PATH, { body: 'seed\n', updatedAt: 5 }],
    ])
    const table = tableOf(records)
    const first = openGlobalStore(table)
    const second = openGlobalStore(table)
    expect(first).not.toBe(second)
    const results = await Promise.allSettled([
      first.write(GLOBAL_AGENTS_PATH, 'a\n', '5'),
      second.write(GLOBAL_AGENTS_PATH, 'b\n', '5'),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    const loser = results[1]
    expect(loser?.status === 'rejected' ? loser.reason : undefined).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(records.get(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'a\n' })
    expect(await second.read(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'a\n' })
  })

  it('blocks ABA after delete and recreate under a frozen clock on the memory store', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(500)
    try {
      const store = new MemoryGlobalStore()
      const created = await store.write(GLOBAL_AGENTS_PATH, 'one\n')
      expect(created.version).toBe('500')
      const next = await store.write(GLOBAL_AGENTS_PATH, 'two\n')
      expect(next.version).toBe('501')
      expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(true)

      const recreated = await store.write(GLOBAL_AGENTS_PATH, 'three\n')
      expect(recreated.version).toBe('502')
      const stale = await failureOf(store.write(GLOBAL_AGENTS_PATH, 'four\n', created.version))
      expect(stale).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_version' },
      })
      expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual(recreated)
    } finally {
      clock.mockRestore()
    }
  })

  it('advances versions under a frozen clock and blocks ABA across domain handles', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const records = new Map<string, unknown>()
      const table = tableOf(records)
      const first = openGlobalStore(table)
      const created = await first.write(GLOBAL_AGENTS_PATH, 'one\n')
      expect(created.version).toBe('1000')
      const next = await first.write(GLOBAL_AGENTS_PATH, 'two\n')
      expect(next.version).toBe('1001')
      expect(await first.remove(GLOBAL_AGENTS_PATH)).toBe(true)

      const second = openGlobalStore(table)
      const recreated = await second.write(GLOBAL_AGENTS_PATH, 'three\n')
      expect(recreated.version).toBe('1002')
      // The version token stays String(updatedAt).
      expect(records.get(GLOBAL_AGENTS_PATH)).toEqual({ body: 'three\n', updatedAt: 1002 })

      for (const oldVersion of [created.version, next.version]) {
        // oxlint-disable-next-line no-await-in-loop -- each stale write must settle before the next version check
        const stale = await failureOf(second.write(GLOBAL_AGENTS_PATH, 'four\n', oldVersion))
        expect(stale).toMatchObject({
          code: 'precondition_failed',
          data: { reason: 'stale_version' },
        })
      }
      expect(await second.read(GLOBAL_AGENTS_PATH)).toEqual(recreated)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('global skill groups', () => {
  it('keeps the skill budget on writes and checks it atomically on removal', async () => {
    const freshStores: readonly [string, () => GlobalStore][] = [
      ['memory', () => new MemoryGlobalStore()],
      ['domain', () => new DomainGlobalStore(tableOf(new Map()))],
    ]
    for (const [name, makeStore] of freshStores) {
      // oxlint-disable-next-line no-await-in-loop -- the memory and domain stores are exercised in a fixed order
      await exerciseSkillBudget(name, makeStore())
    }
  })

  it('removes a whole skill atomically and refuses changed or missing evidence without partial deletion', async () => {
    const freshStores: readonly [string, () => GlobalStore][] = [
      [
        'memory',
        () =>
          new MemoryGlobalStore([
            { path: 'skills/report/SKILL.md', body: 'report', updatedAt: 5 },
            { path: 'skills/report/references/guide.md', body: 'guide', updatedAt: 6 },
            { path: 'skills/report-extra/SKILL.md', body: 'sibling', updatedAt: 8 },
          ]),
      ],
      [
        'domain',
        () =>
          new DomainGlobalStore(
            tableOf(
              new Map<string, unknown>([
                ['skills/report/SKILL.md', { body: 'report', updatedAt: 5 }],
                ['skills/report/references/guide.md', { body: 'guide', updatedAt: 6 }],
                ['skills/report-extra/SKILL.md', { body: 'sibling', updatedAt: 8 }],
              ]),
            ),
          ),
      ],
    ]
    for (const [name, makeStore] of freshStores) {
      // oxlint-disable-next-line no-await-in-loop -- the memory and domain stores are exercised in a fixed order
      await exerciseSkillRemoval(name, makeStore())
    }
  })

  it('rejects disappeared and unexpected members before one atomic batch delete', async () => {
    const manifest = 'skills/report/SKILL.md'
    const guide = 'skills/report/references/guide.md'
    const extra = 'skills/report/templates/extra.md'
    const records = new Map<string, unknown>([
      [manifest, { body: 'report', updatedAt: 5 }],
      [guide, { body: 'guide', updatedAt: 6 }],
    ])
    const deleteOne = vi.fn(async (key: string) => records.delete(key))
    const deleteMany = vi.fn(async (keys: readonly string[]) => {
      let count = 0
      for (const key of new Set(keys)) {
        if (records.delete(key)) count += 1
      }
      return count
    })
    const table: GlobalTableLike = {
      get: (key) => records.get(key),
      entries: () => records.entries(),
      put: async (key, value) => {
        records.set(key, value)
      },
      delete: deleteOne,
      deleteMany,
    }
    const store = new DomainGlobalStore(table)

    records.delete(guide)
    const disappeared = await failureOf(
      store.removeUnit('skills/report', {
        versions: { [manifest]: '5', [guide]: '6' },
      }),
    )
    expect(disappeared).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(deleteMany).not.toHaveBeenCalled()
    expect(records.has(manifest)).toBe(true)

    records.set(guide, { body: 'guide', updatedAt: 6 })
    records.set(extra, { body: 'extra', updatedAt: 7 })
    const unexpected = await failureOf(
      store.removeUnit('skills/report', {
        versions: { [manifest]: '5', [guide]: '6' },
      }),
    )
    expect(unexpected).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: extra },
    })
    expect(deleteMany).not.toHaveBeenCalled()
    expect(records.has(manifest)).toBe(true)
    expect(records.has(guide)).toBe(true)
    expect(records.has(extra)).toBe(true)

    await store.removeUnit('skills/report', {
      versions: { [manifest]: '5', [guide]: '6', [extra]: '7' },
    })
    expect(deleteMany).toHaveBeenCalledTimes(1)
    expect([...(deleteMany.mock.calls[0]?.[0] ?? [])].toSorted()).toEqual(
      [manifest, guide, extra].toSorted(),
    )
    expect(deleteOne).not.toHaveBeenCalled()
    expect(records.size).toBe(0)
  })

  it('leaves every member in place when the pinned batch delete fails', async () => {
    const manifest = 'skills/report/SKILL.md'
    const guide = 'skills/report/references/guide.md'
    const records = new Map<string, unknown>([
      [manifest, { body: 'report', updatedAt: 5 }],
      [guide, { body: 'guide', updatedAt: 6 }],
    ])
    const deleteOne = vi.fn(async (key: string) => records.delete(key))
    const store = new DomainGlobalStore({
      get: (key) => records.get(key),
      entries: () => records.entries(),
      put: async (key, value) => {
        records.set(key, value)
      },
      delete: deleteOne,
      deleteMany: async () => {
        throw new Error('batch rejected')
      },
    })
    await expect(
      store.removeUnit('skills/report', {
        versions: { [manifest]: '5', [guide]: '6' },
      }),
    ).rejects.toThrow('batch rejected')
    expect(deleteOne).not.toHaveBeenCalled()
    expect(records.has(manifest)).toBe(true)
    expect(records.has(guide)).toBe(true)
  })

  it('detects a disappeared expected member in the memory store too', async () => {
    const manifest = 'skills/report/SKILL.md'
    const guide = 'skills/report/references/guide.md'
    const store = new MemoryGlobalStore([
      { path: manifest, body: 'report', updatedAt: 5 },
      { path: guide, body: 'guide', updatedAt: 6 },
    ])
    await store.remove(guide)
    const failure = await failureOf(
      store.removeUnit('skills/report', {
        versions: { [manifest]: '5', [guide]: '6' },
      }),
    )
    expect(failure).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(await store.list('skills/report/')).toEqual([{ path: manifest, bytes: 6, version: '5' }])
  })

  it('refuses an over-budget stored skill without deleting any member', async () => {
    const seeds = Array.from({ length: GLOBAL_REMOVE_MAX_KEYS + 1 }, (_, index) => ({
      path: `skills/report/part${String(index)}.md`,
      body: 'x',
      updatedAt: index + 1,
    }))
    const memory = new MemoryGlobalStore(seeds)
    const memoryFailure = await failureOf(memory.removeUnit('skills/report'))
    expect(memoryFailure).toMatchObject({
      code: 'path_invalid',
      data: { reason: 'too_many_entries' },
    })
    expect((await memory.list('skills/report/')).length).toBe(GLOBAL_REMOVE_MAX_KEYS + 1)

    const domain = new DomainGlobalStore(
      tableOf(
        new Map<string, unknown>(
          seeds.map((seed) => [seed.path, { body: seed.body, updatedAt: seed.updatedAt }]),
        ),
      ),
    )
    const domainFailure = await failureOf(domain.removeUnit('skills/report'))
    expect(domainFailure).toMatchObject({
      code: 'path_invalid',
      data: { reason: 'too_many_entries' },
    })
    expect((await domain.list('skills/report/')).length).toBe(GLOBAL_REMOVE_MAX_KEYS + 1)
  })

  it('serializes a guarded group removal after a queued write and keeps every member on refusal', async () => {
    const records = new Map<string, unknown>([
      ['skills/report/SKILL.md', { body: 'report', updatedAt: 5 }],
      ['skills/report/references/guide.md', { body: 'guide', updatedAt: 6 }],
    ])
    const table = tableOf(records)
    const writer = new DomainGlobalStore(table)
    const remover = new DomainGlobalStore(table)
    const written = writer.write('skills/report/references/guide.md', 'changed', '6')
    const removal = failureOf(
      remover.removeUnit('skills/report', {
        versions: {
          'skills/report/SKILL.md': '5',
          'skills/report/references/guide.md': '6',
        },
      }),
    )
    await written
    expect(await removal).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(records.get('skills/report/SKILL.md')).toEqual({ body: 'report', updatedAt: 5 })
    expect(records.get('skills/report/references/guide.md')).toMatchObject({ body: 'changed' })
  })
})

describe('ensureStorageDomains', () => {
  it('opens the domain with the contracted spec and closes only what it opened', async () => {
    const opened: { name: string; layout?: string; tables: string[] }[] = []
    const closed: string[] = []
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
    }
    const domain = (name: string) => ({
      name,
      table: (table: string) => tables[table],
      close: async () => {
        closed.push(name)
      },
    })
    const open = async (spec: {
      name: string
      layout?: string
      tables: Record<string, unknown>
    }) => {
      opened.push({ name: spec.name, layout: spec.layout, tables: Object.keys(spec.tables) })
      return domain(spec.name)
    }
    const facility = { open, get: () => undefined }
    const ctx = { get: () => facility }

    const handles = await ensureStorageDomains(ctx)
    // The layout is load-bearing: a medium's `per-record` layout refuses a key
    // that is not a bare path segment, and every key of this domain is a relative
    // path (`AGENTS.md`, `skills/<name>/SKILL.md`). `single` keeps the key opaque.
    expect(opened).toEqual([
      { name: GLOBAL_FILES_DOMAIN, layout: 'single', tables: [GLOBAL_FILES_TABLE] },
    ])
    expect(handles?.files).toBe(tables[GLOBAL_FILES_TABLE])

    await handles?.close()
    await handles?.close()
    expect(closed).toEqual([GLOBAL_FILES_DOMAIN])
  })

  it('reuses an already open domain and never closes it', async () => {
    const closed: string[] = []
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
    }
    const domain = (name: string) => ({
      name,
      table: (table: string) => tables[table],
      close: async () => {
        closed.push(name)
      },
    })
    const openCalls: string[] = []
    const facility = {
      open: async (spec: { name: string }) => {
        openCalls.push(spec.name)
        return domain(spec.name)
      },
      get: (name: string) => (name === GLOBAL_FILES_DOMAIN ? domain(name) : undefined),
    }
    const handles = await ensureStorageDomains({ get: () => facility })
    expect(openCalls).toEqual([])
    await handles?.close()
    expect(closed).toEqual([])
  })

  it('is idempotent across calls that race on the same open', async () => {
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
    }
    const open: string[] = []
    const domain = (name: string) => ({ name, table: (table: string) => tables[table] })
    const facility = {
      open: async (spec: { name: string }) => {
        open.push(spec.name)
        throw Object.assign(new Error(`${spec.name} is already open`), { code: 'already-open' })
      },
      get: (name: string) => (open.includes(name) ? domain(name) : undefined),
    }
    const handles = await ensureStorageDomains({ get: () => facility })
    expect(handles?.files).toBe(tables[GLOBAL_FILES_TABLE])
  })

  it('reports no handles when the deployment mounts no facility', async () => {
    expect(await ensureStorageDomains(undefined)).toBeUndefined()
    expect(await ensureStorageDomains({})).toBeUndefined()
    expect(await ensureStorageDomains({ get: () => undefined })).toBeUndefined()
  })

  it('fails loud when the facility cannot open the domain', async () => {
    const failure = await ensureStorageDomains({ get: () => ({}) }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'upstream_error' })
  })
})

describe('global port', () => {
  it('reports storage unavailable when no domain is open', async () => {
    const port = storageGlobalPort({})
    await expect(port.list()).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'storage_unavailable' },
    })
  })

  it('maps files, versions, guarded writes and removals through the core port', async () => {
    const records = new Map<string, unknown>([
      [GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 5 }],
    ])
    const port = storageGlobalPort(contextWith(tableOf(records)))

    expect(await port.list()).toEqual([{ file: GLOBAL_AGENTS_PATH, bytes: 8, updatedAt: 5 }])
    await expect(port.read(GLOBAL_AGENTS_PATH)).resolves.toEqual({
      body: '# rules\n',
      updatedAt: 5,
    })
    await expect(port.read('notes.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })

    const written = await port.write(GLOBAL_AGENTS_PATH, 'new\n', '5')
    expect(written.updatedAt).toBeGreaterThan(5)
    await expect(port.write(GLOBAL_AGENTS_PATH, 'stale\n', '5')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })

    await port.delete(GLOBAL_AGENTS_PATH, {
      versions: { [GLOBAL_AGENTS_PATH]: String(written.updatedAt) },
    })
    await expect(port.read(GLOBAL_AGENTS_PATH)).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })
  })

  it('removes a whole skill directory through the core port and refuses its manifest directly', async () => {
    const records = new Map<string, unknown>([
      ['skills/report/SKILL.md', { body: 'old report', updatedAt: 5 }],
      ['skills/report/references/guide.md', { body: 'guide', updatedAt: 6 }],
      ['skills/other/SKILL.md', { body: 'other', updatedAt: 7 }],
    ])
    const port = storageGlobalPort(contextWith(tableOf(records)))

    await expect(port.delete('skills/report/SKILL.md')).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(records.has('skills/report/SKILL.md')).toBe(true)

    await port.delete('skills/report')
    expect(records.has('skills/report/SKILL.md')).toBe(false)
    expect(records.has('skills/report/references/guide.md')).toBe(false)
    expect(records.get('skills/other/SKILL.md')).toEqual({ body: 'other', updatedAt: 7 })
  })

  it('removes one command or attachment through the core port without touching the manifest', async () => {
    const records = new Map<string, unknown>([
      ['commands/review.md', { body: 'review', updatedAt: 3 }],
      ['skills/report/SKILL.md', { body: 'report', updatedAt: 5 }],
      ['skills/report/references/guide.md', { body: 'guide', updatedAt: 6 }],
    ])
    const port = storageGlobalPort(contextWith(tableOf(records)))

    await port.delete('commands/review.md')
    await port.delete('skills/report/references/guide.md')
    expect(records.has('commands/review.md')).toBe(false)
    expect(records.has('skills/report/references/guide.md')).toBe(false)
    expect(records.get('skills/report/SKILL.md')).toEqual({ body: 'report', updatedAt: 5 })
  })
})
