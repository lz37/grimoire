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
import { SigilError } from 'sigil'
import {
  DomainGlobalStore,
  GLOBAL_AGENTS_PATH,
  GLOBAL_AUDIT_DOMAIN,
  GLOBAL_AUDIT_KIND,
  GLOBAL_AUDIT_TABLE,
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_FILES_TABLE,
  GLOBAL_ROOT,
  MemoryGlobalStore,
  appendGlobalAudit,
  ensureStorageDomains,
  globalAddressPath,
  globalFilePath,
  globalPathHash,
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

  it('writes and removes with the same version contract as the domain', async () => {
    const store = new MemoryGlobalStore([{ path: GLOBAL_AGENTS_PATH, body: 'old\n', updatedAt: 5 }])
    const written = await store.write(GLOBAL_AGENTS_PATH, 'new\n', '5')
    expect(written.body).toBe('new\n')
    expect(Number(written.version)).toBeGreaterThan(5)
    const stale = await store
      .write(GLOBAL_AGENTS_PATH, 'other\n', '5')
      .catch((error: unknown) => error)
    expect(stale).toMatchObject({ code: 'precondition_failed' })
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
    const written = await store.write(GLOBAL_AGENTS_PATH, 'new\n', '5')
    expect(written.body).toBe('new\n')
    // The stamp is the version, and it must move even within one millisecond.
    expect(Number(written.version)).toBeGreaterThan(5)
    expect(await store.read(GLOBAL_AGENTS_PATH)).toEqual(written)

    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(true)
    expect(await store.remove(GLOBAL_AGENTS_PATH)).toBe(false)
    expect(await store.read(GLOBAL_AGENTS_PATH)).toBeUndefined()
  })

  it('holds a write to the version it was given', async () => {
    const store = new DomainGlobalStore(
      tableOf(new Map([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])),
    )
    const stale = await store
      .write(GLOBAL_AGENTS_PATH, 'new\n', '4')
      .catch((error: unknown) => error)
    expect(stale).toMatchObject({ code: 'precondition_failed' })
    expect((stale as SigilError).data).toMatchObject({ reason: 'stale_version' })

    const notAbsent = await store
      .write(GLOBAL_AGENTS_PATH, 'new\n', null)
      .catch((error: unknown) => error)
    expect(notAbsent).toMatchObject({ code: 'precondition_failed' })
  })

  it('creates only when the key is absent', async () => {
    const store = new DomainGlobalStore(tableOf(new Map()))
    const created = await store.write('skills/report/SKILL.md', 'body\n', null)
    expect(created.body).toBe('body\n')
    expect(await store.read('skills/report/SKILL.md')).toEqual(created)
  })

  it('refuses a body past the cap and a path outside the whitelist', async () => {
    const store = new DomainGlobalStore(tableOf(new Map()))
    const tooLarge = await store
      .write(GLOBAL_AGENTS_PATH, 'x'.repeat(GLOBAL_BODY_MAX_BYTES + 1), null)
      .catch((error: unknown) => error)
    expect(tooLarge).toMatchObject({ code: 'path_invalid' })
    expect((tooLarge as SigilError).data).toMatchObject({ reason: 'body_too_large' })

    const outside = await store.write('notes.md', 'body', null).catch((error: unknown) => error)
    expect(outside).toMatchObject({ code: 'path_invalid' })
    expect(records.has('notes.md')).toBe(false)
  })

  it('serializes concurrent writes so one of them loses the version', async () => {
    const store = new DomainGlobalStore(
      tableOf(new Map([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])),
    )
    const results = await Promise.allSettled([
      store.write(GLOBAL_AGENTS_PATH, 'a\n', '5'),
      store.write(GLOBAL_AGENTS_PATH, 'b\n', '5'),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const stored = await store.read(GLOBAL_AGENTS_PATH)
    expect(['a\n', 'b\n']).toContain(stored?.body)
  })
})

describe('ensureStorageDomains', () => {
  it('opens both domains with the contracted specs and closes only what it opened', async () => {
    const opened: { name: string; layout?: string; tables: string[] }[] = []
    const closed: string[] = []
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
      [GLOBAL_AUDIT_TABLE]: tableOf(new Map()),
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
      { name: GLOBAL_AUDIT_DOMAIN, layout: 'single', tables: [GLOBAL_AUDIT_TABLE] },
    ])
    expect(handles?.files).toBe(tables[GLOBAL_FILES_TABLE])
    expect(handles?.audit).toBe(tables[GLOBAL_AUDIT_TABLE])

    await handles?.close()
    await handles?.close()
    expect(closed).toEqual([GLOBAL_FILES_DOMAIN, GLOBAL_AUDIT_DOMAIN])
  })

  it('reuses an already open domain and never closes it', async () => {
    const closed: string[] = []
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
      [GLOBAL_AUDIT_TABLE]: tableOf(new Map()),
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
    expect(openCalls).toEqual([GLOBAL_AUDIT_DOMAIN])
    await handles?.close()
    expect(closed).toEqual([GLOBAL_AUDIT_DOMAIN])
  })

  it('is idempotent across calls that race on the same open', async () => {
    const tables: Record<string, unknown> = {
      [GLOBAL_FILES_TABLE]: tableOf(new Map()),
      [GLOBAL_AUDIT_TABLE]: tableOf(new Map()),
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
    expect(handles?.audit).toBe(tables[GLOBAL_AUDIT_TABLE])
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

describe('global audit', () => {
  it('appends one keyed record with a hash, never the body', async () => {
    const audit = new Map<string, unknown>()
    const ctx = {
      get: () => ({
        get: (domain: string) =>
          domain === GLOBAL_AUDIT_DOMAIN
            ? {
                table: (table: string) =>
                  table === GLOBAL_AUDIT_TABLE ? tableOf(audit) : undefined,
              }
            : undefined,
      }),
    }
    const wrote = await appendGlobalAudit(ctx, {
      requestId: 'req-1',
      tool: 'write',
      target: 'res://global/AGENTS.md',
      outcome: 'applied',
      at: 1_700_000_000_000,
    })
    expect(wrote).toBe(true)
    expect([...audit.entries()]).toEqual([
      [
        '1700000000000-req-1',
        {
          kind: GLOBAL_AUDIT_KIND,
          tool: 'write',
          pathHash: globalPathHash('AGENTS.md'),
          outcome: 'applied',
          at: 1_700_000_000_000,
        },
      ],
    ])
    const [record] = audit.values()
    expect(JSON.stringify(record)).not.toContain('AGENTS')
  })

  it('reports no append when the audit domain is not open', async () => {
    expect(
      await appendGlobalAudit(
        { get: () => undefined },
        { requestId: 'r', tool: 'delete', target: 'res://global/skills/x', outcome: 'failed' },
      ),
    ).toBe(false)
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
