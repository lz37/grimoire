/**
 * The global store: the path whitelist, both implementations, the domain opener,
 * and the structural seam that finds an open `grimoire_files` domain.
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
import type { SigilError } from 'sigil'
import {
  DomainGlobalStore,
  GLOBAL_AGENTS_PATH,
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_FILES_TABLE,
  GLOBAL_ROOT,
  MemoryGlobalStore,
  ensureStorageDomains,
  globalAddressPath,
  globalFilePath,
  globalRemovalTarget,
  isGlobalAddress,
  isGlobalSkillName,
  storageGlobalStore,
  type GlobalTableLike,
} from '#src/storage/global'

/** One table over a plain record map, shaped like the domain's KV handle. */
function tableOf(records: Map<string, unknown>): GlobalTableLike {
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    put: async (key, value) => {
      records.set(key, value)
    },
    delete: async (key) => records.delete(key),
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

  it('writes and removes', async () => {
    const store = new MemoryGlobalStore([{ path: GLOBAL_AGENTS_PATH, body: 'old\n', updatedAt: 5 }])
    const written = await store.write(GLOBAL_AGENTS_PATH, 'new\n')
    expect(written.body).toBe('new\n')
    expect(Number(written.version)).toBeGreaterThan(5)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(true)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(false)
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
    expect((tooLarge as SigilError).data).toMatchObject({ reason: 'body_too_large' })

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

describe('global removal targets', () => {
  it('names the rules file or a whole skill, and nothing else', () => {
    expect(globalRemovalTarget(GLOBAL_AGENTS_PATH)).toEqual({
      kind: 'file',
      key: GLOBAL_AGENTS_PATH,
    })
    expect(globalRemovalTarget('skills/report')).toEqual({
      kind: 'skill',
      name: 'report',
      prefix: 'skills/report/',
    })
    for (const path of ['', 'skills/report/SKILL.md', 'skills/Bad', 'notes.md', 'skills/a/b']) {
      expect(globalRemovalTarget(path)).toBeUndefined()
    }
  })

  it('resolves an address below the root and rejects the root itself', () => {
    expect(isGlobalAddress(GLOBAL_ROOT)).toBe(true)
    expect(isGlobalAddress(`${GLOBAL_ROOT}/AGENTS.md`)).toBe(true)
    expect(isGlobalAddress('res://fs/alpha/abs/x')).toBe(false)
    expect(globalAddressPath(`${GLOBAL_ROOT}/AGENTS.md`)).toBe(GLOBAL_AGENTS_PATH)
    expect(globalAddressPath(GLOBAL_ROOT)).toBeUndefined()
    expect(globalAddressPath('res://docs/index')).toBeUndefined()
  })
})
