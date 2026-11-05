/**
 * The global store: the path whitelist, both implementations, and the
 * structural seam that finds an open `grimoire.files` domain.
 *
 * The seam is the part worth pinning down: this package resolves dsh's
 * storage-domain facility through `ctx.get` and never imports it, so the tests
 * drive exactly the shape the runtime advertises — a facility with `get`, an
 * open domain with `table`, and a KV table with synchronous `get`/`entries`.
 * Everything a deployment cannot provide resolves to "no store", which the read
 * view turns into `storage_unavailable`; nothing here ever answers from a local
 * file or an in-memory shadow.
 */
import { describe, expect, it } from 'vitest'
import {
  DomainGlobalStore,
  GLOBAL_AGENTS_PATH,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_FILES_TABLE,
  MemoryGlobalStore,
  globalFilePath,
  isGlobalSkillName,
  storageGlobalStore,
  type GlobalTableLike,
} from '#src/storage/global'

/** One table over a plain record map, shaped like the domain's KV handle. */
function tableOf(records: Map<string, unknown>): GlobalTableLike {
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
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

describe('global path whitelist', () => {
  it('accepts exactly the rules file and one skill manifest', () => {
    for (const path of [GLOBAL_AGENTS_PATH, 'skills/report/SKILL.md', 'skills/a.b-c_1/SKILL.md']) {
      expect(globalFilePath(path)).toBe(path)
    }
  })

  it('rejects every other path shape', () => {
    for (const path of [
      '',
      '/AGENTS.md',
      'agents.md',
      'AGENTS.MD',
      'notes.md',
      'AGENTS.md/x',
      'skills/report',
      'skills/report/README.md',
      'skills/report/SKILL.md.bak',
      'skills/SKILL.md',
      'skills//SKILL.md',
      'skills/Bad/SKILL.md',
      'skills/a b/SKILL.md',
      'skills/a/b/SKILL.md',
      'skills/./SKILL.md',
      'skills/../SKILL.md',
    ]) {
      expect(globalFilePath(path)).toBeUndefined()
    }
  })

  it('keeps skill names inside the resource alphabet', () => {
    for (const name of ['report', 'a.b-c_1', '-']) expect(isGlobalSkillName(name)).toBe(true)
    for (const name of ['', 'Report', 'a b', '.', '..', 'a/b'])
      expect(isGlobalSkillName(name)).toBe(false)
  })
})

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
    expect(await store.read('skills/y/SKILL.md').catch((error: unknown) => error)).toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('skills/y/SKILL.md'),
    })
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
