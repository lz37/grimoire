/**
 * The global layer through the file tools: `res://global` is protected, and an
 * approval is the only path to a write.
 *
 * Nothing here touches a node: a global file is a record in dsh's storage
 * domain, so the interesting assertions are that no wire call is ever made, that
 * the human is shown the whole change, that a rejected or unapproved change
 * lands nowhere, and that a version conflict is reported rather than forced.
 * The facility is a plain map opened through the real `ensureStorageDomains`, so
 * the opener and the tool path are proved against the same shape.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SigilError } from 'sigil'
import { createApprovalsTool } from '#src/approval/tool'
import type { DomainApply } from '#src/approval/queue'
import { createDeleteTool } from '#src/tools/fs/delete'
import { createEditTool } from '#src/tools/fs/edit'
import { createWriteTool } from '#src/tools/fs/write'
import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_AUDIT_TABLE,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_FILES_TABLE,
  ensureStorageDomains,
  type GlobalTableLike,
} from '#src/storage/global'
import {
  MAIN,
  SUBAGENT,
  TestApproval,
  contextWith,
  execFor,
  mutationDeps,
  nodeLink,
  requestIdOf,
  seam,
  sigilData,
} from '../../approval/harness.js'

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
  readonly audit: Map<string, unknown>
  /** The facility the tool contexts resolve `storageDomain` to. */
  readonly facility: unknown
}

/**
 * Build one opened deployment.
 *
 * The domains are opened by {@link ensureStorageDomains}, not by the fake, so a
 * test that reaches a tool proves the opener and the tool agree on the seam.
 *
 * @param seed - initial `grimoire_files` records.
 * @returns the two record maps and the facility to mount.
 */
async function openedStorage(seed: Iterable<[string, unknown]> = []): Promise<FakeStorage> {
  const files = new Map(seed)
  const audit = new Map<string, unknown>()
  const opened = new Set<string>()
  const tables: Record<string, unknown> = {
    [GLOBAL_FILES_TABLE]: tableOf(files),
    [GLOBAL_AUDIT_TABLE]: tableOf(audit),
  }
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
  const handles = await ensureStorageDomains(contextWith(undefined, facility))
  expect(handles).toBeDefined()
  return { files, audit, facility }
}

/** One execution context for a tool over one opened deployment. */
function toolContext(storage: FakeStorage | undefined): Context {
  return contextWith(undefined, storage?.facility)
}

/** A write tool over a node that must never be called. */
function globalWriteTool(approval: TestApproval, storage: FakeStorage | undefined) {
  const planned = nodeLink(() => {
    throw new Error('a global write must never reach a node')
  })
  return {
    planned,
    tool: createWriteTool(mutationDeps(planned, toolContext(storage), approval.surface)),
  }
}

/** The single audit record a deployment holds, or undefined. */
function auditRecord(storage: FakeStorage): Record<string, unknown> | undefined {
  const [record] = storage.audit.values()
  return record as Record<string, unknown> | undefined
}

describe('global write', () => {
  it('shows the whole change, then stores exactly one body', async () => {
    const storage = await openedStorage()
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const { planned, tool } = globalWriteTool(approval, storage)

    const value = await tool.execute(
      {
        file_path: 'res://global/AGENTS.md',
        content: '# rules\n',
        reason: 'document the shared rule',
      },
      execFor(MAIN),
    )

    expect(value).toMatchObject({
      path: 'res://global/AGENTS.md',
      operation: 'create',
      before: null,
      after: '# rules\n',
    })
    expect(planned.calls).toHaveLength(0)
    expect(storage.files.get(GLOBAL_AGENTS_PATH)).toMatchObject({ body: '# rules\n' })

    const question = questions.requests[0]
    expect(question?.reason).toBe('protected write: res://global/AGENTS.md')
    expect(question?.displayReason.en).toContain('Creates the file')
    expect(question?.displayReason.en).toContain('# rules\n')
    expect(question?.displayReason.en).toContain('document the shared rule')

    // One audit record: identifiers and a verdict, never the body.
    expect(storage.audit.size).toBe(1)
    const record = auditRecord(storage)
    expect(record).toMatchObject({
      kind: GLOBAL_FILES_DOMAIN,
      tool: 'write',
      outcome: 'applied',
      pathHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      at: expect.any(Number),
    })
    expect(JSON.stringify(record)).not.toContain('# rules')
    expect(approval.queue.size).toBe(0)
  })

  it('replaces an existing body and holds the write to the version shown', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const value = await tool.execute(
      {
        file_path: 'res://global/AGENTS.md',
        content: 'new\n',
        reason: 'tighten the rule',
      },
      execFor(MAIN),
    )

    expect(value).toMatchObject({ operation: 'update', before: 'old\n', after: 'new\n' })
    expect(questions.requests[0]?.displayReason.en).toContain('Replaces version 5')
    expect(questions.requests[0]?.displayReason.en).toContain('old\n')
  })

  it('stores nothing when the human rejects', async () => {
    const storage = await openedStorage()
    const approval = new TestApproval(seam('rejected').service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const error = await tool
      .execute(
        {
          file_path: 'res://global/AGENTS.md',
          content: '# rules\n',
          reason: 'document the shared rule',
        },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_denied' })
    expect(sigilData(error)).toMatchObject({ reason: 'approval_rejected' })
    expect(storage.files.size).toBe(0)
    expect(storage.audit.size).toBe(0)
  })

  it('requires a reason before anything is asked or written', async () => {
    const storage = await openedStorage()
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const error = await tool
      .execute({ file_path: 'res://global/AGENTS.md', content: '# rules\n' }, execFor(MAIN))
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'reason_required' })
    expect(sigilData(error)).toMatchObject({ reason: 'reason_required', tool: 'write' })
    expect(questions.requests).toHaveLength(0)
    expect(storage.files.size).toBe(0)
    expect(storage.audit.size).toBe(0)
  })

  it('reports a version conflict as precondition_failed and never forces it', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])
    const questions = seam(() => {
      // Someone else changes the file while the question is open.
      storage.files.set(GLOBAL_AGENTS_PATH, { body: 'other\n', updatedAt: 6 })
      return Promise.resolve('allowed-once')
    })
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const error = await tool
      .execute(
        {
          file_path: 'res://global/AGENTS.md',
          content: 'new\n',
          reason: 'tighten the rule',
        },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(SigilError)
    expect(error).toMatchObject({ code: 'precondition_failed' })
    expect(sigilData(error)).toMatchObject({ reason: 'stale_version' })
    expect(storage.files.get(GLOBAL_AGENTS_PATH)).toMatchObject({ body: 'other\n' })
    expect(auditRecord(storage)).toMatchObject({ outcome: 'failed' })
  })

  it('parks a subagent request and applies it only when the main agent forwards it', async () => {
    const storage = await openedStorage()
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const parked = await tool
      .execute(
        {
          file_path: 'res://global/skills/report/SKILL.md',
          content: '# report\n',
          reason: 'add the reporting skill',
        },
        execFor(SUBAGENT),
      )
      .catch((failure: unknown) => failure)
    const id = requestIdOf(parked)
    expect(parked).toMatchObject({ code: 'approval_pending' })
    expect(storage.files.size).toBe(0)
    expect(approval.injected[0]?.agentId).toBe(MAIN.id)

    const [record] = approval.queue.all()
    expect(record?.tool).toBe('write')
    expect(record?.canonicalPath).toBe('res://global/skills/report/SKILL.md')
    expect(record?.apply).toEqual({
      kind: 'domain',
      domain: GLOBAL_FILES_DOMAIN,
      op: 'write',
      keys: ['skills/report/SKILL.md'],
      value: '# report\n',
      ifVersion: null,
    })

    const before = approval.injected.length
    const approvals = createApprovalsTool({
      linkFor: () => undefined,
      approval: approval.surface,
    })
    const value = await approvals.execute({ action: 'forward', id }, execFor(MAIN))

    expect(value).toMatchObject({ action: 'forward', id, state: 'applied' })
    expect(storage.files.get('skills/report/SKILL.md')).toMatchObject({ body: '# report\n' })
    expect(auditRecord(storage)).toMatchObject({ tool: 'write', outcome: 'applied' })
    const delivered = approval.injected.slice(before)
    expect(delivered.map((message) => message.agentId).toSorted()).toEqual(
      [MAIN.id, SUBAGENT.id].toSorted(),
    )
    for (const message of delivered) {
      expect(message.text.startsWith('[protected change applied]')).toBe(true)
    }
  })

  it('rejects every global address outside the two shapes', async () => {
    const storage = await openedStorage()
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const { tool } = globalWriteTool(approval, storage)

    const failures = await Promise.all(
      [
        'res://global',
        'res://global/',
        'res://global/notes.md',
        'res://global/AGENTS.MD',
        'res://global/skills/report/README.md',
        'res://global/skills/Bad/SKILL.md',
        'res://global/skills/report/SKILL.md.bak',
      ].map((file_path) =>
        tool
          .execute({ file_path, content: 'body\n', reason: 'why' }, execFor(MAIN))
          .catch((failure: unknown) => failure),
      ),
    )
    for (const error of failures) expect(error).toMatchObject({ code: 'path_invalid' })
    expect(storage.files.size).toBe(0)
    expect(storage.audit.size).toBe(0)
  })

  it('fails closed when the deployment has no storage domain', async () => {
    const approval = new TestApproval(seam('allowed-once').service)
    const { tool } = globalWriteTool(approval, undefined)

    const error = await tool
      .execute({ file_path: 'res://global/AGENTS.md', content: 'x', reason: 'why' }, execFor(MAIN))
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_invalid' })
    expect(sigilData(error)).toMatchObject({ reason: 'storage_unavailable' })
    expect(approval.queue.size).toBe(0)
  })
})

describe('global edit', () => {
  it('applies one literal replacement to the stored body', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n- alpha\n', updatedAt: 9 }],
    ])
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const planned = nodeLink(() => {
      throw new Error('a global edit must never reach a node')
    })
    const tool = createEditTool(mutationDeps(planned, toolContext(storage), approval.surface))

    const value = await tool.execute(
      {
        file_path: 'res://global/skills/report/SKILL.md',
        old_string: 'alpha',
        new_string: 'beta',
        reason: 'rename the flag',
      },
      execFor(MAIN),
    )

    expect(value).toMatchObject({
      path: 'res://global/skills/report/SKILL.md',
      before: '# report\n- alpha\n',
      after: '# report\n- beta\n',
    })
    expect(planned.calls).toHaveLength(0)
    expect(storage.files.get('skills/report/SKILL.md')).toMatchObject({
      body: '# report\n- beta\n',
    })
    expect(questions.requests[0]?.displayReason.en).toContain('- alpha')
    expect(questions.requests[0]?.displayReason.en).toContain('- beta')
  })

  it('raises the native edit codes for a missing target and a bad match', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: 'alpha alpha\n', updatedAt: 9 }],
    ])
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createEditTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )

    const missing = await tool
      .execute(
        {
          file_path: 'res://global/skills/gone/SKILL.md',
          old_string: 'a',
          new_string: 'b',
          reason: 'why',
        },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(missing).toMatchObject({ code: 'FS_NOT_FOUND' })

    const noMatch = await tool
      .execute(
        {
          file_path: 'res://global/skills/report/SKILL.md',
          old_string: 'gamma',
          new_string: 'b',
          reason: 'why',
        },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(noMatch).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })

    const ambiguous = await tool
      .execute(
        {
          file_path: 'res://global/skills/report/SKILL.md',
          old_string: 'alpha',
          new_string: 'b',
          reason: 'why',
        },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(ambiguous).toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
    expect(storage.files.get('skills/report/SKILL.md')).toMatchObject({ body: 'alpha alpha\n' })
  })
})

describe('global delete', () => {
  it('removes a whole skill after one approval, listing its keys', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n', updatedAt: 3 }],
      [GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 4 }],
    ])
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service, 10_000, storage.facility)
    const planned = nodeLink(() => {
      throw new Error('a global removal must never reach a node')
    })
    const tool = createDeleteTool(mutationDeps(planned, toolContext(storage), approval.surface))

    // No `recursive`: a skill is a unit, not a directory tree.
    const value = await tool.execute(
      { file_path: 'res://global/skills/report', reason: 'retire the skill' },
      execFor(MAIN),
    )

    expect(value).toEqual({
      path: 'res://global/skills/report',
      count: 1,
      deleted: [{ path: 'res://global/skills/report/SKILL.md', kind: 'file' }],
      failed: [],
    })
    expect(planned.calls).toHaveLength(0)
    expect(storage.files.has('skills/report/SKILL.md')).toBe(false)
    expect(storage.files.has(GLOBAL_AGENTS_PATH)).toBe(true)
    const question = questions.requests[0]
    expect(question?.toolName).toBe('delete')
    expect(question?.displayReason.en).toContain('Removes 1 entry')
    expect(question?.displayReason.en).toContain('res://global/skills/report/SKILL.md')
    expect(auditRecord(storage)).toMatchObject({ tool: 'delete', outcome: 'applied' })
  })

  it('removes the rules file and reports a missing one', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: '# rules\n', updatedAt: 4 }]])
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createDeleteTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )

    const value = await tool.execute(
      { file_path: 'res://global/AGENTS.md', reason: 'drop the global rules' },
      execFor(MAIN),
    )
    expect(value).toMatchObject({ path: 'res://global/AGENTS.md', count: 1 })
    expect(storage.files.size).toBe(0)

    const missing = await tool
      .execute(
        { file_path: 'res://global/AGENTS.md', reason: 'drop the global rules' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(missing).toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('raises corruption instead of claiming a broken skill never existed', async () => {
    const storage = await openedStorage([['skills/broken/SKILL.md', 'not a record']])
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createDeleteTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )

    const error = await tool
      .execute(
        { file_path: 'res://global/skills/broken', reason: 'retire the skill' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'upstream_error' })
    expect(storage.files.size).toBe(1)
    expect(storage.audit.size).toBe(0)
  })

  it('refuses a single file inside a skill, and parks a subagent removal', async () => {
    const storage = await openedStorage([
      ['skills/report/SKILL.md', { body: '# report\n', updatedAt: 3 }],
    ])
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createDeleteTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )

    const inside = await tool
      .execute(
        { file_path: 'res://global/skills/report/SKILL.md', reason: 'retire the skill' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(inside).toMatchObject({ code: 'path_invalid' })

    const parked = await tool
      .execute(
        { file_path: 'res://global/skills/report', reason: 'retire the skill' },
        execFor(SUBAGENT),
      )
      .catch((failure: unknown) => failure)
    expect(parked).toMatchObject({ code: 'approval_pending' })
    const [record] = approval.queue.all()
    expect(record?.apply).toEqual({
      kind: 'domain',
      domain: GLOBAL_FILES_DOMAIN,
      op: 'remove',
      keys: ['skills/report/SKILL.md'],
    })
    expect(storage.files.size).toBe(1)
  })
})

describe('model schemas', () => {
  it('carry no version, approval or precondition field', () => {
    const approval = new TestApproval()
    const planned = nodeLink(() => undefined)
    const deps = mutationDeps(planned, toolContext(undefined), approval.surface)
    for (const tool of [
      createWriteTool(deps),
      createEditTool(deps),
      createDeleteTool(deps),
      createApprovalsTool({ linkFor: () => undefined, approval: approval.surface }),
    ]) {
      for (const field of ['version', 'approval', 'ifVersion', 'precondition']) {
        expect(tool.parameters).not.toHaveProperty(field)
      }
    }
  })
})

describe('audit domain', () => {
  it('is opened alongside the files domain and never records a body', async () => {
    const storage = await openedStorage()
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createWriteTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )
    await tool.execute(
      { file_path: 'res://global/AGENTS.md', content: 'secret body\n', reason: 'why' },
      execFor(MAIN),
    )
    const [key, record] = [...storage.audit.entries()][0] ?? []
    expect(key).toMatch(/^\d+-[\w-]{16}$/)
    expect(JSON.stringify(record)).not.toContain('secret body')
  })
})

describe('apply record shape', () => {
  it('is one domain write with the version the preview showed', async () => {
    const storage = await openedStorage([[GLOBAL_AGENTS_PATH, { body: 'old\n', updatedAt: 5 }]])
    const approval = new TestApproval(seam('allowed-once').service, 10_000, storage.facility)
    const tool = createWriteTool(
      mutationDeps(
        nodeLink(() => undefined),
        toolContext(storage),
        approval.surface,
      ),
    )
    await tool
      .execute(
        { file_path: 'res://global/AGENTS.md', content: 'new\n', reason: 'why' },
        execFor(SUBAGENT),
      )
      .catch(() => undefined)
    const [record] = approval.queue.all()
    const apply: DomainApply = nodeApplyOrDomain(record?.apply)
    expect(apply).toEqual({
      kind: 'domain',
      domain: GLOBAL_FILES_DOMAIN,
      op: 'write',
      keys: [GLOBAL_AGENTS_PATH],
      value: 'new\n',
      ifVersion: '5',
    })
  })
})

/** Narrow a record's landing action to the domain variant a global test expects. */
function nodeApplyOrDomain(apply: unknown): DomainApply {
  if (typeof apply !== 'object' || apply === null) throw new Error('expected a landing action')
  const kind = Reflect.get(apply, 'kind')
  if (kind !== 'domain') throw new Error(`expected a domain apply, got ${String(kind)}`)
  return apply as DomainApply
}
