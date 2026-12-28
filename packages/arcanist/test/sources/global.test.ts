import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { GLOBAL_BODY_MAX_BYTES, GLOBAL_REMOVE_MAX_KEYS } from '#arcanist/domain/global'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { PROGRAM_FS } from '#arcanist/program/context'
import { globalSource } from '#arcanist/sources/global'

import type { GlobalStorePort } from '#arcanist/ports/types'
import type { ProgramOptions } from '#arcanist/program/context'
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
      if (row === undefined) {
        throw new CoreError('path_invalid', `global file ${file} is not stored`, {
          reason: 'not_found',
        })
      }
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
    delete: async (file, guard) => {
      const isSkill = file.startsWith('skills/') && file.split('/').length === 2
      const keys = isSkill
        ? [...rows.keys()].filter((key) => key.startsWith(`${file}/`))
        : rows.has(file)
          ? [file]
          : []
      if (guard !== undefined) {
        for (const [key, expected] of Object.entries(guard.versions)) {
          const inTarget = isSkill ? key.startsWith(`${file}/`) : key === file
          if (!inTarget) continue
          const row = rows.get(key)
          if (row === undefined || String(row.updatedAt) !== expected) {
            throw new CoreError('precondition_failed', `${key} changed`, {
              reason: 'stale_version',
              path: key,
            })
          }
        }
        for (const key of keys) {
          if (!Object.hasOwn(guard.versions, key)) {
            throw new CoreError('precondition_failed', `read ${key} before removing it`, {
              reason: 'not_observed',
              path: key,
            })
          }
        }
      }
      for (const key of keys) rows.delete(key)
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
    const { store } = memoryStore({ 'skills/notes/SKILL.md': { body, updatedAt: 7 } })
    const source = globalSource(
      store,
      call({ maxBytes: Buffer.byteLength(body, 'utf8') }),
      new MemoryObservationStore(),
    )

    const outcome = await source.read('skills/notes/SKILL.md', ['1-2'])

    expect(outcome.program).toEqual({ status: 'complete', value: body })
    expect(outcome.program?.value).toBe(body)
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.value).toMatchObject({
      file: 'skills/notes/SKILL.md',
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
    const exact = memoryStore({ 'AGENTS.md': { body, updatedAt: 1 } })
    const fits = await globalSource(
      exact.store,
      call({ maxBytes: 5 }),
      new MemoryObservationStore(),
    ).read('AGENTS.md')
    expect(fits.program).toEqual({ status: 'complete', value: body })

    const over = memoryStore({ 'AGENTS.md': { body, updatedAt: 1 } })
    const observations = new MemoryObservationStore()
    const limited = await globalSource(over.store, call({ maxBytes: 4 }), observations).read(
      'AGENTS.md',
    )
    expect(limited.program).toEqual({ status: 'limit', reason: 'program_bytes' })
    expect(limited.program).not.toHaveProperty('value')
    expect(limited.value).not.toHaveProperty('program')

    // A limited program read never establishes an observation.
    await expect(
      globalSource(over.store, call({ maxBytes: 64, version: '1' }), observations).write(
        'AGENTS.md',
        'next',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    expect(over.writes).toHaveLength(0)
  })

  it('keeps an empty body as a complete empty program string', async () => {
    const { store } = memoryStore({ 'skills/empty/SKILL.md': { body: '', updatedAt: 2 } })
    const outcome = await globalSource(
      store,
      call({ maxBytes: 1 }),
      new MemoryObservationStore(),
    ).read('skills/empty/SKILL.md')

    expect(outcome.program).toEqual({ status: 'complete', value: '' })
    expect(outcome.program).toHaveProperty('value', '')
  })

  it('keeps entries outside a selected directory page only in the full program value', async () => {
    const { store } = memoryStore({
      'skills/a/SKILL.md': { body: 'a', updatedAt: 1 },
      'skills/b/SKILL.md': { body: 'b', updatedAt: 2 },
      'AGENTS.md': { body: 'c', updatedAt: 3 },
    })
    const page = await globalSource(store, call({ maxBytes: 1024 })).list('skills', ['1-1'])
    expect(page.program).toMatchObject({
      status: 'complete',
      value: {
        path: 'skills',
        total: 2,
        files: [{ file: 'skills/a/SKILL.md' }, { file: 'skills/b/SKILL.md' }],
      },
    })
    expect(page.text).not.toContain('skills/b/SKILL.md')
    expect(JSON.stringify(page.value)).not.toContain('skills/b/SKILL.md')
  })

  it('keeps a list program object beside the untouched display value', async () => {
    const { store } = memoryStore({ 'AGENTS.md': { body: 'hello', updatedAt: 3 } })
    const source = globalSource(store, call({ maxBytes: 1024 }), new MemoryObservationStore())

    const outcome = await source.list()

    expect(outcome.program).toEqual({
      status: 'complete',
      value: {
        path: '.',
        files: [{ file: 'AGENTS.md', bytes: 5, updatedAt: 3 }],
        total: 1,
      },
    })
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.value).toMatchObject({ path: '.', total: 1 })
  })
})

describe('global program mutations', () => {
  it('passes the observed version token as the conditional write expectation', async () => {
    const { store, writes, rows } = memoryStore({ 'AGENTS.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    const writtenBody = '第一行\r\nnext'

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')
    await globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
      'AGENTS.md',
      writtenBody,
    )
    expect(writes).toEqual([{ file: 'AGENTS.md', body: writtenBody, expected: '5' }])
    expect(rows.get('AGENTS.md')?.body).toBe(writtenBody)

    // The completed write updated the observation to its returned token.
    const updated = String(rows.get('AGENTS.md')?.updatedAt)
    expect(updated).toBe('11')
    const editedBody = ['第一行', '长'.repeat(300)].join('\r\n')
    await globalSource(store, call({ maxBytes: 1024, version: updated }), observations).edit(
      'AGENTS.md',
      { oldString: 'next', newString: '长'.repeat(300), replaceAll: false },
    )
    expect(writes.at(-1)).toEqual({ file: 'AGENTS.md', body: editedBody, expected: '11' })
    expect(rows.get('AGENTS.md')?.body).toBe(editedBody)
  })

  it('refuses omitted, stale, and unobserved program versions before writing', async () => {
    const { store, writes } = memoryStore({ 'AGENTS.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')

    await expect(
      globalSource(store, call({ maxBytes: 1024 }), observations).write('AGENTS.md', 'omitted'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '4' }), observations).write(
        'AGENTS.md',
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
      ).write('AGENTS.md', 'unobserved'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    expect(writes).toHaveLength(0)
  })

  it('treats null as a guarded create only', async () => {
    const { store, writes } = memoryStore({ 'AGENTS.md': { body: 'hello', updatedAt: 5 } })
    const observations = new MemoryObservationStore()

    // No prior observation is required for a guarded create.
    await globalSource(store, call({ maxBytes: 1024, version: null }), observations).write(
      'skills/new/SKILL.md',
      'fresh',
    )
    expect(writes[0]).toEqual({ file: 'skills/new/SKILL.md', body: 'fresh', expected: null })

    // The port refuses an existing target for an absent guard.
    await expect(
      globalSource(
        store,
        call({ maxBytes: 1024, version: null }),
        new MemoryObservationStore(),
      ).write('AGENTS.md', 'overwrite'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes.at(-1)?.expected).toBeNull()

    // A prior file observation also makes a null expectation stale locally.
    const observed = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observed).read('AGENTS.md')
    const before = writes.length
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: null }), observed).write(
        'AGENTS.md',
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

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('AGENTS.md', {
        oldString: 'old',
        newString: 'new',
        replaceAll: false,
      }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })

    expect(writes).toEqual([{ file: 'AGENTS.md', body: 'new', expected: '5' }])
    // The refused edit kept the prior observation: a second attempt still
    // reaches the conditional write with the same token.
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('AGENTS.md', {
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

    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')
    readVersion = 6
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).edit('AGENTS.md', {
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
    const { store, writes, rows } = memoryStore({ 'AGENTS.md': { body: 'one', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')
    await globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
      'AGENTS.md',
      'two',
    )
    expect(rows.get('AGENTS.md')?.updatedAt).toBe(11)

    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
        'AGENTS.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    expect(writes).toHaveLength(1)
  })

  it('keeps ordinary writes unconditional and per-Agent program observations isolated', async () => {
    const { store, writes } = memoryStore({ 'AGENTS.md': { body: 'one', updatedAt: 5 } })
    const first = new MemoryObservationStore()
    const second = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), first).read('AGENTS.md')

    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }, 'agent-b'), second).write(
        'AGENTS.md',
        'stale-agent',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed' },
    })
    await globalSource(store, call(undefined, 'agent-b'), second).write('AGENTS.md', 'ordinary')
    expect(writes).toEqual([{ file: 'AGENTS.md', body: 'ordinary' }])
    expect(writes[0]).not.toHaveProperty('expected')
  })

  it('leaves delete unguarded and records the removed path as absent', async () => {
    const { store, writes, rows } = memoryStore({ 'AGENTS.md': { body: 'one', updatedAt: 5 } })
    const observations = new MemoryObservationStore()
    await globalSource(store, call({ maxBytes: 1024 }), observations).read('AGENTS.md')
    await globalSource(store, call({ maxBytes: 1024, version: 'ignored' }), observations).delete(
      'AGENTS.md',
    )
    expect(rows.has('AGENTS.md')).toBe(false)

    // The old file version is now a stale observation, proving delete recorded
    // the removed path as absent rather than leaving the earlier version.
    await expect(
      globalSource(store, call({ maxBytes: 1024, version: '5' }), observations).write(
        'AGENTS.md',
        'stale',
      ),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    await globalSource(store, call({ maxBytes: 1024, version: null }), observations).write(
      'AGENTS.md',
      'recreated',
    )
    expect(writes).toEqual([{ file: 'AGENTS.md', body: 'recreated', expected: null }])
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

describe('global commands, attachments, and directories', () => {
  it('writes, reads, edits, lists, and deletes commands and skill attachments', async () => {
    const { store, rows } = memoryStore({
      'AGENTS.md': { body: 'rules', updatedAt: 1 },
      'skills/report/SKILL.md': { body: 'manifest', updatedAt: 2 },
      'skills/report/references/guide.md': { body: 'guide', updatedAt: 3 },
      'skills/report-extra/SKILL.md': { body: 'other', updatedAt: 4 },
    })
    const source = globalSource(store)
    await source.write('commands/review.md', 'do $ARGUMENTS')
    await source.write('skills/report/templates/out.md', 'template')

    const root = await source.list()
    expect(root.value).toMatchObject({
      path: '.',
      total: 6,
      files: [
        { file: 'AGENTS.md' },
        { file: 'commands/review.md' },
        { file: 'skills/report-extra/SKILL.md' },
        { file: 'skills/report/SKILL.md' },
        { file: 'skills/report/references/guide.md' },
        { file: 'skills/report/templates/out.md' },
      ],
    })
    const commands = await source.list('commands')
    expect(commands.value).toMatchObject({
      path: 'commands',
      total: 1,
      files: [{ file: 'commands/review.md' }],
    })
    const skill = await source.list('skills/report')
    expect(skill.value).toMatchObject({
      path: 'skills/report',
      total: 3,
      files: [
        { file: 'skills/report/SKILL.md' },
        { file: 'skills/report/references/guide.md' },
        { file: 'skills/report/templates/out.md' },
      ],
    })
    const nested = await source.read('skills/report/references')
    expect(nested.value).toMatchObject({
      path: 'skills/report/references',
      total: 1,
      files: [{ file: 'skills/report/references/guide.md' }],
    })
    await expect(source.list('skills/report/references/guide.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_a_directory' },
    })
    const empty = await source.list('skills/report/references/missing')
    expect(empty.value).toMatchObject({ path: 'skills/report/references/missing', total: 0 })
    expect(empty.text).toContain('No entries.')

    const viaRead = await source.read('skills/report', ['3-3'])
    expect(viaRead.value).toMatchObject({
      path: 'skills/report',
      total: 3,
      files: [{ file: 'skills/report/SKILL.md' }],
    })

    await source.edit('skills/report/references/guide.md', {
      oldString: 'guide',
      newString: 'updated guide',
      replaceAll: false,
    })
    expect(rows.get('skills/report/references/guide.md')?.body).toBe('updated guide')
    await source.delete('skills/report/references/guide.md')
    expect(rows.has('skills/report/references/guide.md')).toBe(false)
    expect(rows.has('skills/report/SKILL.md')).toBe(true)
    await source.delete('commands/review.md')
    expect(rows.has('commands/review.md')).toBe(false)
    expect(rows.has('skills/report-extra/SKILL.md')).toBe(true)

    await expect(source.read('commands/review.md')).rejects.toBeDefined()
    await expect(source.list('AGENTS.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_a_directory' },
    })
  })

  it('refuses a new skill file past the 32-file budget but allows overwrites', async () => {
    const entries = Array.from({ length: GLOBAL_REMOVE_MAX_KEYS }, (_, index) => ({
      file: `skills/report/part${String(index)}.md`,
      bytes: 1,
      updatedAt: 1,
    }))
    const write = vi.fn(async () => ({ updatedAt: 2 }))
    const source = globalSource({
      list: async () => entries,
      read: async () => ({ body: '', updatedAt: 1 }),
      write,
      delete: async () => {},
    })

    await expect(source.write('skills/report/extra.md', 'x')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'too_many_entries' },
    })
    expect(write).not.toHaveBeenCalled()
    await expect(source.write('skills/report/part0.md', 'updated')).resolves.toMatchObject({
      value: { file: 'skills/report/part0.md', updatedAt: 2 },
    })
    expect(write).toHaveBeenCalledTimes(1)
  })
})

describe('global policy', () => {
  it('refuses illegal file and removal paths before storage mutates', async () => {
    const list = vi.fn(async () => [])
    const read = vi.fn(async () => ({ body: 'old', updatedAt: 1 }))
    const write = vi.fn(async () => ({ updatedAt: 2 }))
    const remove = vi.fn(async () => {})
    const store: GlobalStorePort = {
      list,
      read,
      write,
      delete: remove,
    }
    const source = globalSource(store)

    await expect(source.read('notes.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })
    await expect(source.write('notes.md', 'body')).rejects.toMatchObject({
      code: 'path_invalid',
    })
    await expect(
      source.edit('notes.md', { oldString: 'old', newString: 'new', replaceAll: false }),
    ).rejects.toMatchObject({ code: 'path_invalid', data: { reason: 'not_found' } })
    await expect(source.delete('notes.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })
    await expect(source.delete('skills/report/SKILL.md')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })
    const program: ProgramOptions = {
      maxBytes: 1024,
      [PROGRAM_FS]: {
        observations: new MemoryObservationStore(),
        removal: {
          versionFor: () => {
            throw new Error('an invalid removal must not look up evidence')
          },
          descendants: () => undefined,
        },
      },
    }
    await expect(
      globalSource(store, {
        agentId: 'agent-a',
        signal: new AbortController().signal,
        log: () => {},
        program,
      }).delete('skills/report/SKILL.md'),
    ).rejects.toMatchObject({ code: 'path_invalid', data: { reason: 'not_found' } })
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('refuses a write or edit body above the global cap before storage writes', async () => {
    const { store, writes, rows } = memoryStore({
      'AGENTS.md': { body: 'hello', updatedAt: 5 },
    })
    const source = globalSource(store)
    const oversize = 'x'.repeat(GLOBAL_BODY_MAX_BYTES + 1)

    await expect(source.write('AGENTS.md', oversize)).rejects.toMatchObject({
      code: 'path_invalid',
      data: {
        reason: 'body_too_large',
        path: 'grimoire:global/AGENTS.md',
        bytes: GLOBAL_BODY_MAX_BYTES + 1,
      },
    })
    await expect(
      source.edit('AGENTS.md', { oldString: 'hello', newString: oversize, replaceAll: false }),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'body_too_large', path: 'grimoire:global/AGENTS.md' },
    })
    expect(writes).toHaveLength(0)
    expect(rows.get('AGENTS.md')?.body).toBe('hello')
  })

  it('refuses a skill removal above the removal budget before removing anything', async () => {
    const entries = Array.from({ length: GLOBAL_REMOVE_MAX_KEYS + 1 }, (_, index) => ({
      file: `skills/report/part${String(index)}.md`,
      bytes: 1,
      updatedAt: 1,
    }))
    const remove = vi.fn(async () => {})
    const store: GlobalStorePort = {
      list: async () => entries,
      read: async () => ({ body: '', updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: remove,
    }

    await expect(globalSource(store).delete('skills/report')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'too_many_entries' },
    })
    expect(remove).not.toHaveBeenCalled()
  })

  it('removes a whole skill directory and keeps siblings in a direct delete', async () => {
    const { store, rows } = memoryStore({
      'skills/report/SKILL.md': { body: 'old report', updatedAt: 5 },
      'skills/other/SKILL.md': { body: 'other', updatedAt: 7 },
    })
    const source = globalSource(store)

    await expect(source.delete('skills/report')).resolves.toMatchObject({
      value: { file: 'skills/report', deleted: true },
    })
    expect(rows.has('skills/report/SKILL.md')).toBe(false)
    expect(rows.has('skills/other/SKILL.md')).toBe(true)
  })

  it('guards a program skill removal with every current member and unchanged versions', async () => {
    const manifest = 'skills/report/SKILL.md'
    const guide = 'skills/report/references/guide.md'
    const { store, rows } = memoryStore({
      [manifest]: { body: 'old report', updatedAt: 5 },
      [guide]: { body: 'guide', updatedAt: 6 },
      'skills/report-extra/SKILL.md': { body: 'sibling prefix', updatedAt: 8 },
    })
    const observations = new MemoryObservationStore()
    const run = (
      versions: Record<string, string>,
      descendants: Record<string, string> = versions,
    ) => {
      const program: ProgramOptions = {
        maxBytes: 1024,
        [PROGRAM_FS]: {
          observations,
          removal: {
            versionFor: (path: string) => versions[path],
            descendants: () => descendants,
          },
        },
      }
      return globalSource(store, {
        agentId: 'agent-a',
        signal: new AbortController().signal,
        log: () => {},
        program,
      })
    }

    await expect(run({}).delete('skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: manifest },
    })
    await expect(run({ [manifest]: '5' }).delete('skills/report')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: guide },
    })
    await expect(
      run({ [manifest]: '5', [guide]: '4' }).delete('skills/report'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version', path: guide },
    })
    await expect(
      run(
        { [manifest]: '5', [guide]: '6' },
        { [manifest]: '5', [guide]: '6', 'skills/report/references/old.md': '7' },
      ).delete('skills/report'),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_version', path: 'skills/report/references/old.md' },
    })
    expect(rows.has(manifest)).toBe(true)
    expect(rows.has(guide)).toBe(true)

    await expect(
      run({ [manifest]: '5', [guide]: '6' }).delete('skills/report'),
    ).resolves.toMatchObject({
      value: { file: 'skills/report', deleted: true },
    })
    expect(rows.has(manifest)).toBe(false)
    expect(rows.has(guide)).toBe(false)
    expect(rows.has('skills/report-extra/SKILL.md')).toBe(true)
  })

  it('requires an observed version to remove one command or attachment', async () => {
    const { store, rows } = memoryStore({
      'commands/review.md': { body: 'review', updatedAt: 3 },
      'skills/report/references/guide.md': { body: 'guide', updatedAt: 4 },
    })
    const observations = new MemoryObservationStore()
    const run = (versions: Record<string, string>) => {
      const program: ProgramOptions = {
        maxBytes: 1024,
        [PROGRAM_FS]: {
          observations,
          removal: {
            versionFor: (path: string) => versions[path],
            descendants: () => versions,
          },
        },
      }
      return globalSource(store, {
        agentId: 'agent-a',
        signal: new AbortController().signal,
        log: () => {},
        program,
      })
    }

    await expect(run({}).delete('commands/review.md')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'not_observed', path: 'commands/review.md' },
    })
    await expect(
      run({ 'commands/review.md': '3' }).delete('commands/review.md'),
    ).resolves.toMatchObject({ value: { file: 'commands/review.md', deleted: true } })
    expect(rows.has('commands/review.md')).toBe(false)
    expect(rows.has('skills/report/references/guide.md')).toBe(true)
  })

  it('refuses deleting a nested attachment directory as a file target', async () => {
    const entries = [
      { file: 'skills/report/SKILL.md', bytes: 1, updatedAt: 5 },
      { file: 'skills/report/references/guide.md', bytes: 1, updatedAt: 6 },
    ]
    const remove = vi.fn(async () => {})
    const source = globalSource({
      list: async () => entries,
      read: async () => ({ body: '', updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: remove,
    })

    await expect(source.delete('skills/report/references')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'not_found' },
    })
    expect(remove).not.toHaveBeenCalled()
  })

  it('delegates one direct skill removal to storage and keeps same-prefix siblings', async () => {
    const entries = [
      { file: 'skills/report/SKILL.md', bytes: 1, updatedAt: 5 },
      { file: 'skills/report/references/guide.md', bytes: 1, updatedAt: 6 },
      { file: 'skills/report-extra/SKILL.md', bytes: 1, updatedAt: 8 },
    ]
    const remove = vi.fn(async () => {})
    const source = globalSource({
      list: async () => entries,
      read: async () => ({ body: '', updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: remove,
    })

    await expect(source.delete('skills/report')).resolves.toMatchObject({
      value: { file: 'skills/report', deleted: true },
    })
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('skills/report')
  })
})
