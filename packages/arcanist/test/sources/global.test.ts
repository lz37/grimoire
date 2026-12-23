import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { globalSource } from '#arcanist/sources/global'

import type { GlobalStorePort } from '#arcanist/ports/types'
import type { CallContext } from '#arcanist/tools/spec'

function call(program?: CallContext['program'], agentId = 'agent-a'): CallContext {
  return {
    agentId,
    signal: new AbortController().signal,
    log: () => {},
    ...(program === undefined ? {} : { program }),
  }
}

interface StoreWrite {
  readonly file: string
  readonly body: string
  readonly expected?: string | null
}

/**
 * An in-memory global store with the conditional write the host port owns.
 *
 * A string expectation compares the current row's version token, a null
 * expectation creates only when the key is absent, and undefined writes
 * unconditionally, matching ordinary model calls.
 */
function memoryStore(initial: Record<string, { body: string; updatedAt: number }> = {}) {
  const rows = new Map(Object.entries(initial).map(([file, row]) => [file, { ...row }] as const))
  const writes: StoreWrite[] = []
  let clock = 10
  const store: GlobalStorePort = {
    list: async () =>
      [...rows].map(([file, row]) => ({
        file,
        bytes: Buffer.byteLength(row.body, 'utf8'),
        updatedAt: row.updatedAt,
      })),
    read: async (file) => {
      const row = rows.get(file)
      if (row === undefined) throw new CoreError('upstream_error', `no ${file}`)
      return { body: row.body, updatedAt: row.updatedAt }
    },
    write: async (file, body, expected) => {
      writes.push({ file, body, ...(expected === undefined ? {} : { expected }) })
      const current = rows.get(file)
      if (expected === null) {
        if (current !== undefined) {
          throw new CoreError('precondition_failed', `${file} exists`, { reason: 'stale_version' })
        }
      } else if (typeof expected === 'string') {
        if (current === undefined || String(current.updatedAt) !== expected) {
          throw new CoreError('precondition_failed', `${file} changed`, {
            reason: 'stale_version',
          })
        }
      }
      const updatedAt = (clock += 1)
      rows.set(file, { body, updatedAt })
      return { updatedAt }
    },
    delete: async (file) => {
      rows.delete(file)
      // A skill-directory delete removes its real stored key.
      const prefix = file.endsWith('/') ? file : `${file}/`
      for (const key of rows.keys()) {
        if (key.startsWith(prefix)) rows.delete(key)
      }
    },
  }
  return { store, rows, writes }
}

describe('global program data', () => {
  it('returns the complete raw virtual text when it fits the byte budget', async () => {
    const body = [
      '第一行',
      '↳literal',
      '长'.repeat(300),
      ...Array.from({ length: 2005 }, (_, index) => `line ${String(index)}`),
    ].join('\r\n')
    const { store } = memoryStore({ 'notes/a.md': { body, updatedAt: 7 } })
    const source = globalSource(
      store,
      call({ maxBytes: Buffer.byteLength(body, 'utf8') }),
      new MemoryObservationStore(),
    )

    const outcome = await source.read('notes/a.md', ['1-2'])

    expect(outcome.program).toEqual({ status: 'complete', value: body })
    expect(outcome.program?.value).toBe(body)
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.value).toMatchObject({
      file: 'notes/a.md',
      updatedAt: 7,
      first_line: 1,
      last_line: 2,
      truncated: true,
    })
    expect(outcome.text).not.toContain('line 2004')
    expect(outcome.text).not.toContain('长'.repeat(300))
  })

  it('measures a program string by raw UTF-8 bytes and limits without a value', async () => {
    const body = 'café' // five UTF-8 bytes, four JS code units
    const exact = memoryStore({ 'a.md': { body, updatedAt: 1 } })
    const fits = await globalSource(
      exact.store,
      call({ maxBytes: 5 }),
      new MemoryObservationStore(),
    ).read('a.md')
    expect(fits.program).toEqual({ status: 'complete', value: body })

    const over = memoryStore({ 'a.md': { body, updatedAt: 1 } })
    const observations = new MemoryObservationStore()
    const limited = await globalSource(over.store, call({ maxBytes: 4 }), observations).read('a.md')
    expect(limited.program).toEqual({ status: 'limit', reason: 'program_bytes' })
    expect(limited.program).not.toHaveProperty('value')
    expect(limited.value).not.toHaveProperty('program')

    // A limited program read never establishes an observation.
    await expect(
      globalSource(over.store, call({ maxBytes: 64, version: '1' }), observations).write(
        'a.md',
        'next',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    expect(over.writes).toHaveLength(0)
  })

  it('keeps an empty body as a complete empty program string', async () => {
    const { store } = memoryStore({ 'empty.md': { body: '', updatedAt: 2 } })
    const outcome = await globalSource(
      store,
      call({ maxBytes: 1 }),
      new MemoryObservationStore(),
    ).read('empty.md')

    expect(outcome.program).toEqual({ status: 'complete', value: '' })
    expect(outcome.program).toHaveProperty('value', '')
  })

  it('keeps entries outside a selected directory page only in the full program value', async () => {
    const { store } = memoryStore({
      'src/a.md': { body: 'a', updatedAt: 1 },
      'src/b.md': { body: 'b', updatedAt: 2 },
      'other/c.md': { body: 'c', updatedAt: 3 },
    })
    const page = await globalSource(store, call({ maxBytes: 1024 })).list('src', ['1-1'])
    expect(page.program).toMatchObject({
      status: 'complete',
      value: {
        path: 'src',
        total: 2,
        files: [{ file: 'src/a.md' }, { file: 'src/b.md' }],
      },
    })
    expect(page.text).not.toContain('src/b.md')
    expect(JSON.stringify(page.value)).not.toContain('src/b.md')
  })

  it('keeps a list program object beside the untouched display value', async () => {
    const { store } = memoryStore({ 'a.md': { body: 'hello', updatedAt: 3 } })
    const source = globalSource(store, call({ maxBytes: 1024 }), new MemoryObservationStore())

    const outcome = await source.list()

    expect(outcome.program).toEqual({
      status: 'complete',
      value: {
        path: '.',
        files: [{ file: 'a.md', bytes: 5, updatedAt: 3 }],
        total: 1,
      },
    })
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.value).toMatchObject({ path: '.', total: 1 })
  })
})

describe('global program mutations', () => {
  it('passes the observed version token as the conditional write expectation', async () => {
    const { store, writes, rows } = memoryStore({ 'a.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    const writtenBody = '第一行\r\nnext'

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')
    await globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
      'a.md',
      writtenBody,
    )
    expect(writes).toEqual([{ file: 'a.md', body: writtenBody, expected: '5' }])
    expect(rows.get('a.md')?.body).toBe(writtenBody)

    // The completed write updated the observation to its returned token.
    const updated = String(rows.get('a.md')?.updatedAt)
    expect(updated).toBe('11')
    const editedBody = ['第一行', '长'.repeat(300)].join('\r\n')
    await globalSource(store, call({ maxBytes: 1024, version: updated }), observations).edit(
      'a.md',
      { oldString: 'next', newString: '长'.repeat(300), replaceAll: false },
    )
    expect(writes.at(-1)).toEqual({ file: 'a.md', body: editedBody, expected: '11' })
    expect(rows.get('a.md')?.body).toBe(editedBody)
  })

  it('refuses omitted, stale, and unobserved program versions before writing', async () => {
    const { store, writes } = memoryStore({ 'a.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')

    await expect(
      globalSource(store, call({ maxBytes: 1024 }), observations).write('a.md', 'omitted'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '4' }), observations).write(
        'a.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    await expect(
      globalSource(
        store,
        call({ maxBytes: 1024, version: '5' }),
        new MemoryObservationStore(),
      ).write('a.md', 'unobserved'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    expect(writes).toHaveLength(0)
  })

  it('treats null as a guarded create only', async () => {
    const { store, writes } = memoryStore({ 'a.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()

    // No prior observation is required for a guarded create.
    await globalSource(store, call({ maxBytes: 1024, version: null }), observations).write(
      'new.md',
      'fresh',
    )
    expect(writes[0]).toEqual({ file: 'new.md', body: 'fresh', expected: null })

    // The port refuses an existing target for an absent guard.
    await expect(
      globalSource(
        store,
        call({ maxBytes: 1024, version: null }),
        new MemoryObservationStore(),
      ).write('a.md', 'overwrite'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes.at(-1)?.expected).toBeNull()

    // A prior file observation also makes a null expectation stale locally.
    const observed = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observed).read('a.md')
    const before = writes.length
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: null }), observed).write(
        'a.md',
        'overwrite',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes).toHaveLength(before)
  })

  it('uses the conditional write for edit and leaves the observation unchanged on refusal', async () => {
    const writes: StoreWrite[] = []
    const observations = new MemoryObservationStore()
    const store: GlobalStorePort = {
      list: async () => [],
      read: async () => ({ body: 'old', updatedAt: 5 }),
      write: async (file, body, expected) => {
        writes.push({ file, body, ...(expected === undefined ? {} : { expected }) })
        throw new CoreError('precondition_failed', 'changed', { reason: 'stale_version' })
      },
      delete: async () => {},
    }

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('a.md', {
        oldString: 'old',
        newString: 'new',
        replaceAll: false,
      }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })

    expect(writes).toEqual([{ file: 'a.md', body: 'new', expected: '5' }])
    // The refused edit kept the prior observation: a second attempt still
    // reaches the conditional write with the same token.
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('a.md', {
        oldString: 'old',
        newString: 'new',
        replaceAll: false,
      }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes).toHaveLength(2)
  })

  it('refuses an edit when the row changed between observation and read', async () => {
    const observations = new MemoryObservationStore()
    let readVersion = 5
    const writes: StoreWrite[] = []
    const store: GlobalStorePort = {
      list: async () => [],
      read: async () => ({ body: 'old', updatedAt: readVersion }),
      write: async (file, body, expected) => {
        writes.push({ file, body, ...(expected === undefined ? {} : { expected }) })
        return { updatedAt: 9 }
      },
      delete: async () => {},
    }

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')
    readVersion = 6
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('a.md', {
        oldString: 'old',
        newString: 'new',
        replaceAll: false,
      }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes).toHaveLength(0)
  })

  it('does not let a later observation authorize an older program version', async () => {
    const { store, writes, rows } = memoryStore({ 'a.md': { body: 'one', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')
    await globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
      'a.md',
      'two',
    )
    expect(rows.get('a.md')?.updatedAt).toBe(11)

    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
        'a.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes).toHaveLength(1)
  })

  it('keeps ordinary writes unconditional and per-Agent program observations isolated', async () => {
    const { store, writes } = memoryStore({ 'a.md': { body: 'one', updatedAt: 5 } })
    const first = new MemoryObservationStore()
    const second = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), first).read('a.md')

    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }, 'agent-b'), second).write(
        'a.md',
        'stale-agent',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    await globalSource(store, call(undefined, 'agent-b'), second).write('a.md', 'ordinary')
    expect(writes).toEqual([{ file: 'a.md', body: 'ordinary' }])
    expect(writes[0]).not.toHaveProperty('expected')
  })

  it('leaves delete unguarded and records the removed path as absent', async () => {
    const { store, writes, rows } = memoryStore({ 'a.md': { body: 'one', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('a.md')
    await globalSource(store, call({ maxBytes: 1024, version: 'ignored' }), observations).delete(
      'a.md',
    )
    expect(rows.has('a.md')).toBe(false)

    // The old file version is now a stale observation, proving delete recorded
    // the removed path as absent rather than leaving the earlier version.
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
        'a.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    await globalSource(store, call({ maxBytes: 1024, version: null }), observations).write(
      'a.md',
      'recreated',
    )
    expect(writes).toEqual([{ file: 'a.md', body: 'recreated', expected: null }])
  })

  it('invalidates a skill’s real key so a same-Agent guarded create works after directory delete', async () => {
    const { store, writes, rows } = memoryStore({
      'skills/report/SKILL.md': { body: 'old report', updatedAt: 5 },
      'skills/other/SKILL.md': { body: 'other', updatedAt: 7 },
    })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('skills/report/SKILL.md')

    await globalSource(store, call({ maxBytes: 1024 }), observations).delete('skills/report')
    expect(rows.has('skills/report/SKILL.md')).toBe(false)
    expect(rows.has('skills/other/SKILL.md')).toBe(true)

    // The old version was invalidated, not left alongside the directory entry.
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
        'skills/report/SKILL.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })

    await globalSource(store, call({ maxBytes: 1024, version: null }), observations).write(
      'skills/report/SKILL.md',
      'fresh report',
    )
    expect(writes.at(-1)).toEqual({
      file: 'skills/report/SKILL.md',
      body: 'fresh report',
      expected: null,
    })
  })
})
