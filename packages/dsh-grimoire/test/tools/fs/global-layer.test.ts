/**
 * The global layer through the file tools: `res://global` is a domain record,
 * not a node path, so a write, edit or removal lands directly.
 *
 * Nothing here touches a node: a global file is a record in dsh's storage
 * domain, so the interesting assertions are that no wire call is ever made, that
 * the stored body and its reported before/after agree, and that an address the
 * layer does not hold is refused locally. The facility is a plain map opened
 * through the real `ensureStorageDomains`, so the opener and the tool path are
 * proved against the same shape.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { NodeRegistry, SigilError } from 'sigil'
import { createDeleteTool } from '#src/tools/fs/delete'
import { createEditTool } from '#src/tools/fs/edit'
import { createWriteTool } from '#src/tools/fs/write'
import type { RemoteLink } from '#src/tools/remote'
import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_FILES_TABLE,
  GLOBAL_REASON_BODY_TOO_LARGE,
  GLOBAL_REASON_STORAGE_UNAVAILABLE,
  ensureStorageDomains,
  type GlobalTableLike,
} from '#src/storage/global'

/** The node every global test would connect, and must never call. */
const NODE = 'alpha'
const NODE_ID = 'node-1'

/** One recorded request, as the stub node received it. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** One table over a plain record map, with the domain's synchronous reads. */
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

/** A storage-domain facility over plain maps, opened through the real opener. */
interface FakeStorage {
  readonly files: Map<string, unknown>
  /** The facility the tool contexts resolve `storageDomain` to. */
  readonly facility: unknown
}

/**
 * Build one opened deployment.
 *
 * The domain is opened by {@link ensureStorageDomains}, not by the fake, so a
 * test that reaches a tool proves the opener and the tool agree on the seam.
 *
 * @param seed - initial `grimoire_files` records.
 * @returns the record map and the facility to mount.
 */
async function openedStorage(seed: Iterable<[string, unknown]> = []): Promise<FakeStorage> {
  const files = new Map(seed)
  const opened = new Set<string>()
  const tables: Record<string, unknown> = { [GLOBAL_FILES_TABLE]: tableOf(files) }
  const domain = (name: string) => ({
    name,
    table: (table: string) => tables[table],
    close: async () => undefined,
  })
  const facility = {
    get: (name: string) => (opened.has(name) ? domain(name) : undefined),
    open: async (spec: { name: string }) => {
      opened.add(spec.name)
      return domain(spec.name)
    },
  }
  const handles = await ensureStorageDomains(contextWith(facility))
  expect(handles).toBeDefined()
  return { files, facility }
}

/** A plugin context whose `storageDomain` facility is the given one. */
function contextWith(facility: unknown): Context {
  return {
    get: (name: string) => (name === 'storageDomain' ? facility : undefined),
    emit: () => undefined,
    waterfall: (_event: string, ...rest: readonly unknown[]) => {
      const fallback = rest.at(-1)
      return typeof fallback === 'function' ? Reflect.apply(fallback, undefined, []) : undefined
    },
  } as unknown as Context
}

/** One execution carrying an agent identity. */
function execFor(agentId = 'main-1'): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: { id: agentId },
  } as unknown as ToolRunContext
}

/** One recording link whose every request fails the test that made it. */
function nodeLink(): { readonly link: RemoteLink; readonly calls: Call[] } {
  const calls: Call[] = []
  const link: RemoteLink = {
    async request<Result>(method: string, params: unknown): Promise<Result> {
      calls.push({
        method,
        params:
          typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {},
      })
      throw new Error('a global call must never reach a node')
    },
  }
  return { link, calls }
}

/** The deps a global mutation tool needs: one admitted node, one context. */
function mutationDeps(ctx: Context): {
  readonly registry: NodeRegistry
  readonly linkFor: (nodeId: string) => RemoteLink | undefined
  readonly ctx: Context
} {
  const registry = new NodeRegistry()
  registry.admit(
    {
      node_id: NODE_ID,
      name: NODE,
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    new Date('2026-01-01T00:00:00.000Z'),
  )
  const planned = nodeLink()
  return {
    registry,
    linkFor: (nodeId: string) => (nodeId === NODE_ID ? planned.link : undefined),
    ctx,
  }
}

/** Run one call that must fail and return its error for inspection. */
async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

/** The structured body of one failed call, narrowed rather than cast. */
function sigilData(error: unknown): unknown {
  if (!(error instanceof SigilError)) throw new Error(`expected a SigilError, got ${String(error)}`)
  return error.data
}

describe('global write', () => {
  it('stores exactly one body without reaching a node', async () => {
    const storage = await openedStorage()
    const planned = nodeLink()
    const tool = createWriteTool(mutationDeps(contextWith(storage.facility)))

    const value = await tool.execute(
      { file_path: 'res://global/AGENTS.md', content: '# rules\n' },
      execFor(),
    )

    expect(value).toMatchObject({
      path: 'res://global/AGENTS.md',
      operation: 'create',
      before: null,
      after: '# rules\n',
    })
    expect(planned.calls).toHaveLength(0)
    expect(storage.files.get(GLOBAL_AGENTS_PATH)).toMatchObject({ body: '# rules\n' })
    expect(storage.files.size).toBe(1)
  })

  it('replaces an existing body and reports the change it made', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])
    const tool = createWriteTool(mutationDeps(contextWith(storage.facility)))

    const value = await tool.execute(
      { file_path: 'res://global/AGENTS.md', content: 'new\n' },
      execFor(),
    )

    expect(value).toMatchObject({ operation: 'update', before: 'old\n', after: 'new\n' })
    expect(storage.files.get(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'new\n' })
  })

  it('refuses a body above the global bound', async () => {
    const storage = await openedStorage()
    const tool = createWriteTool(mutationDeps(contextWith(storage.facility)))

    const error = await caught(() =>
      tool.execute(
        { file_path: 'res://global/AGENTS.md', content: 'x'.repeat(GLOBAL_BODY_MAX_BYTES + 1) },
        execFor(),
      ),
    )

    expect(error).toBeInstanceOf(SigilError)
    expect(error).toMatchObject({
      code: 'path_invalid',
      data: { reason: GLOBAL_REASON_BODY_TOO_LARGE },
    })
    expect(storage.files.size).toBe(0)
  })

  it('rejects every global address outside the two shapes', async () => {
    const storage = await openedStorage()
    const tool = createWriteTool(mutationDeps(contextWith(storage.facility)))

    const failures = await Promise.all(
      [
        'res://global',
        'res://global/',
        'res://global/notes.md',
        'res://global/AGENTS.MD',
        'res://global/skills/report/README.md',
        'res://global/skills/Bad/SKILL.md',
        'res://global/skills/report/SKILL.md.bak',
      ].map((file_path) => caught(() => tool.execute({ file_path, content: 'body\n' }, execFor()))),
    )
    for (const error of failures) expect(error).toMatchObject({ code: 'path_invalid' })
    expect(storage.files.size).toBe(0)
  })

  it('fails closed when the deployment has no storage domain', async () => {
    const tool = createWriteTool(mutationDeps(contextWith(undefined)))

    const error = await caught(() =>
      tool.execute({ file_path: 'res://global/AGENTS.md', content: 'x' }, execFor()),
    )

    expect(error).toMatchObject({ code: 'path_invalid' })
    expect(sigilData(error)).toMatchObject({ reason: GLOBAL_REASON_STORAGE_UNAVAILABLE })
  })
})

describe('global edit', () => {
  it('applies one literal replacement to the stored body', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n- alpha\n', updatedAt: 9 }],
    ])
    const tool = createEditTool(mutationDeps(contextWith(storage.facility)))

    const value = await tool.execute(
      {
        file_path: 'res://global/skills/report/SKILL.md',
        old_string: 'alpha',
        new_string: 'beta',
      },
      execFor(),
    )

    expect(value).toMatchObject({
      path: 'res://global/skills/report/SKILL.md',
      before: '# report\n- alpha\n',
      after: '# report\n- beta\n',
    })
    expect(storage.files.get('skills/report/SKILL.md')).toMatchObject({
      body: '# report\n- beta\n',
    })
  })

  it('raises the native edit codes for a missing target and a bad match', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: 'alpha alpha\n', updatedAt: 9 }],
    ])
    const tool = createEditTool(mutationDeps(contextWith(storage.facility)))

    const missing = await caught(() =>
      tool.execute(
        {
          file_path: 'res://global/skills/gone/SKILL.md',
          old_string: 'a',
          new_string: 'b',
        },
        execFor(),
      ),
    )
    expect(missing).toMatchObject({ code: 'FS_NOT_FOUND' })

    const noMatch = await caught(() =>
      tool.execute(
        {
          file_path: 'res://global/skills/report/SKILL.md',
          old_string: 'gamma',
          new_string: 'b',
        },
        execFor(),
      ),
    )
    expect(noMatch).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })

    const ambiguous = await caught(() =>
      tool.execute(
        {
          file_path: 'res://global/skills/report/SKILL.md',
          old_string: 'alpha',
          new_string: 'b',
        },
        execFor(),
      ),
    )
    expect(ambiguous).toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
    expect(storage.files.get('skills/report/SKILL.md')).toMatchObject({ body: 'alpha alpha\n' })
  })
})

describe('global delete', () => {
  it('removes a whole skill immediately, listing its keys', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n', updatedAt: 3 }],
      [GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 4 }],
    ])
    const planned = nodeLink()
    const tool = createDeleteTool(mutationDeps(contextWith(storage.facility)))

    // No `recursive`: a skill is a unit, not a directory tree.
    const value = await tool.execute({ file_path: 'res://global/skills/report' }, execFor())

    expect(value).toEqual({
      path: 'res://global/skills/report',
      count: 1,
      deleted: [{ path: 'res://global/skills/report/SKILL.md', kind: 'file' }],
      failed: [],
    })
    expect(planned.calls).toHaveLength(0)
    expect(storage.files.has('skills/report/SKILL.md')).toBe(false)
    expect(storage.files.has(GLOBAL_AGENTS_PATH)).toBe(true)
  })

  it('removes the rules file and reports a missing one', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 4 }]])
    const tool = createDeleteTool(mutationDeps(contextWith(storage.facility)))

    const value = await tool.execute({ file_path: 'res://global/AGENTS.md' }, execFor())
    expect(value).toMatchObject({ path: 'res://global/AGENTS.md', count: 1 })
    expect(storage.files.size).toBe(0)

    const missing = await caught(() =>
      tool.execute({ file_path: 'res://global/AGENTS.md' }, execFor()),
    )
    expect(missing).toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('raises corruption instead of claiming a broken skill never existed', async () => {
    const storage = await openedStorage([['skills/broken/SKILL.md', 'not a record']])
    const tool = createDeleteTool(mutationDeps(contextWith(storage.facility)))

    const error = await caught(() =>
      tool.execute({ file_path: 'res://global/skills/broken' }, execFor()),
    )

    expect(error).toMatchObject({ code: 'upstream_error' })
    expect(storage.files.size).toBe(1)
  })

  it('refuses a single file inside a skill', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n', updatedAt: 3 }],
    ])
    const tool = createDeleteTool(mutationDeps(contextWith(storage.facility)))

    const inside = await caught(() =>
      tool.execute({ file_path: 'res://global/skills/report/SKILL.md' }, execFor()),
    )
    expect(inside).toMatchObject({ code: 'path_invalid' })
    expect(storage.files.size).toBe(1)
  })
})

describe('model schemas', () => {
  it('carry no version, precondition or reason field', () => {
    const deps = mutationDeps(contextWith(undefined))
    for (const tool of [createWriteTool(deps), createEditTool(deps), createDeleteTool(deps)]) {
      for (const field of ['version', 'ifVersion', 'precondition', 'reason']) {
        expect(tool.parameters).not.toHaveProperty(field)
      }
    }
  })
})

describe('stored record shape', () => {
  it('keeps a body and a write stamp, and nothing else', async () => {
    const storage = await openedStorage()
    const tool = createWriteTool(mutationDeps(contextWith(storage.facility)))
    await tool.execute({ file_path: 'res://global/AGENTS.md', content: 'secret body\n' }, execFor())

    const record = storage.files.get(GLOBAL_AGENTS_PATH)
    expect(record).toMatchObject({ body: 'secret body\n', updatedAt: expect.any(Number) })
    if (typeof record !== 'object' || record === null) throw new Error('expected a stored record')
    expect(Object.keys(record).toSorted()).toEqual(['body', 'updatedAt'])
  })
})
