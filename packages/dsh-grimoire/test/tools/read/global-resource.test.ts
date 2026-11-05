/**
 * The global read adapter, as the dispatcher calls it.
 *
 * `res://global` and its two file shapes are the only readable resources whose
 * bytes come from dsh's storage domain rather than from a node, a compiled
 * document or the registry. The contract under test is therefore: which
 * addresses this root owns, what it refuses, that the shared window applies,
 * and that a deployment with no open domain fails closed with
 * `storage_unavailable` instead of answering from anywhere else.
 */
import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_REASON_STORAGE_UNAVAILABLE,
  GLOBAL_ROOT,
} from '#src/storage/global'
import { globalReadResource } from '#src/tools/read/resources/global'
import type {
  GlobalResourcePlan,
  ReadContext,
  ReadTarget,
  TextReadValue,
} from '#src/tools/read/types'

const SKILL_PATH = 'skills/report/SKILL.md'

const RULES = '# Global rules\nBe brief.\n'

/** One target the dispatcher would build for `uri`, with its selector split. */
function target(
  uri: string,
  options: { selector?: string; offset?: number; limit?: number } = {},
): ReadTarget {
  const { selector } = options
  return {
    uri,
    base: selector === undefined ? uri : uri.slice(0, -selector.length),
    ...(selector === undefined ? {} : { selector }),
    offset: options.offset ?? 1,
    limit: options.limit ?? 2000,
  }
}

/** An index with no global domain behind it: the fail-closed deployment. */
const NO_STORE = {
  deps: {},
  exec: { signal: new AbortController().signal },
} as unknown as ReadContext

/** A context whose `storageDomain` facility holds one open `grimoire_files`. */
function contextWith(records: Record<string, unknown>): ReadContext {
  const table = {
    get: (key: string) => records[key],
    entries: () => Object.entries(records).values(),
  }
  return {
    deps: {
      ctx: {
        get: (service: string) =>
          service === 'storageDomain' ? { get: () => ({ table: () => table }) } : undefined,
      },
    },
    exec: { signal: new AbortController().signal },
  } as unknown as ReadContext
}

/** The directory the adapter tests serve: one rules file and one skill. */
const RECORDS: Record<string, unknown> = {
  [GLOBAL_AGENTS_PATH]: { body: RULES, updatedAt: 1_700_000_000_000 },
  [SKILL_PATH]: { body: '# report\n\nWeekly.\n', updatedAt: 1_700_000_001_000 },
  'notes.md': { body: 'not part of the layer', updatedAt: 1 },
}

/** The numbered text of one window, joined for a compact assertion. */
function text(value: TextReadValue): string {
  return value.lines.map((line) => line.text).join('\n')
}

/** Read one parsed plan, asserting the adapter produced a text window. */
async function readText(plan: GlobalResourcePlan, context: ReadContext): Promise<TextReadValue> {
  return (await globalReadResource.read(plan, context)) as TextReadValue
}

/** Parse an address this root must refuse outright. */
function parse(
  uri: string,
  options: { selector?: string; offset?: number; limit?: number } = {},
): GlobalResourcePlan | undefined {
  return globalReadResource.parse(target(uri, options))
}

describe('global read resource', () => {
  it('owns exactly the global root', () => {
    expect(globalReadResource.root).toBe(GLOBAL_ROOT)
    expect(parse('res://docs')).toBeUndefined()
    expect(parse('res://globals/AGENTS.md')).toBeUndefined()
    expect(parse('res://fs/alpha/abs/AGENTS.md')).toBeUndefined()
  })

  it('parses the index and both whitelisted file shapes', () => {
    expect(parse(GLOBAL_ROOT)).toMatchObject({ kind: 'global-index', uri: GLOBAL_ROOT })
    expect(parse(`${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH}`)).toMatchObject({
      kind: 'global-file',
      path: GLOBAL_AGENTS_PATH,
      uri: `${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH}`,
    })
    expect(parse(`${GLOBAL_ROOT}/${SKILL_PATH}`)).toMatchObject({
      kind: 'global-file',
      path: SKILL_PATH,
    })
  })

  it('keeps the selector for the shared window and rejects every other path', () => {
    expect(parse(`${GLOBAL_ROOT}/${SKILL_PATH}:2-3`, { selector: ':2-3' })).toMatchObject({
      kind: 'global-file',
      path: SKILL_PATH,
      uri: `${GLOBAL_ROOT}/${SKILL_PATH}`,
      selector: ':2-3',
    })
    for (const uri of [
      `${GLOBAL_ROOT}/`,
      `${GLOBAL_ROOT}/notes.md`,
      `${GLOBAL_ROOT}/skills/report`,
      `${GLOBAL_ROOT}/skills/report/README.md`,
      `${GLOBAL_ROOT}/skills/Bad/SKILL.md`,
      `${GLOBAL_ROOT}/skills/report/SKILL.md.bak`,
      `${GLOBAL_ROOT}/AGENTS.md/x`,
    ]) {
      expect(parse(uri)).toBeUndefined()
    }
  })

  it('lists what the domain stores, with byte lengths, as text/plain', async () => {
    const plan = parse(GLOBAL_ROOT)
    if (plan === undefined) throw new Error('expected a global index plan')

    const value = await readText(plan, contextWith(RECORDS))
    expect(value.content_type).toBe('text/plain')
    expect(value.path).toBe(GLOBAL_ROOT)
    expect(value.offset).toBe(1)
    const rendered = text(value)
    expect(rendered).toContain(`res://global/${GLOBAL_AGENTS_PATH}  (${RULES.length} B)`)
    expect(rendered).toContain(`res://global/${SKILL_PATH}  (${'# report\n\nWeekly.\n'.length} B)`)
    // The store filters the whitelist, so an unrelated record is not an address.
    expect(rendered).not.toContain('notes.md')
    expect(globalReadResource.selected?.(plan)).toBe(false)
  })

  it('says so when the domain is open and empty', async () => {
    const plan = parse(GLOBAL_ROOT)
    if (plan === undefined) throw new Error('expected a global index plan')

    const value = await readText(plan, contextWith({}))
    expect(text(value)).toContain('(no global rules or skills are stored)')
  })

  it('reads one stored file inside the caller window and applies selectors', async () => {
    const whole = parse(`${GLOBAL_ROOT}/${SKILL_PATH}`)
    const selected = parse(`${GLOBAL_ROOT}/${SKILL_PATH}:1-2`, { selector: ':1-2' })
    const narrow = parse(`${GLOBAL_ROOT}/${SKILL_PATH}`, { offset: 3, limit: 1 })
    if (whole === undefined || selected === undefined || narrow === undefined) {
      throw new Error('expected global file plans')
    }

    const value = await readText(whole, contextWith(RECORDS))
    expect(value).toMatchObject({ path: `${GLOBAL_ROOT}/${SKILL_PATH}`, offset: 1 })
    expect(value.totalLines).toBe(3)
    expect(text(value)).toBe('# report\n\nWeekly.')

    const window = await readText(selected, contextWith(RECORDS))
    expect(window.lines).toEqual(value.lines.slice(0, 2))
    expect(window.totalLines).toBe(3)
    expect(globalReadResource.selected?.(selected)).toBe(true)

    const paged = await readText(narrow, contextWith(RECORDS))
    expect(paged.offset).toBe(3)
    expect(text(paged)).toBe('Weekly.')
  })

  it('fails closed when no storage domain is mounted', async () => {
    const plans = [parse(GLOBAL_ROOT), parse(`${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH}`)]
    const refused = plans.map(async (plan) => {
      if (plan === undefined) throw new Error('expected a global plan')
      await expect(globalReadResource.read(plan, NO_STORE)).rejects.toMatchObject({
        code: 'path_invalid',
        data: { reason: GLOBAL_REASON_STORAGE_UNAVAILABLE },
      })
    })
    await Promise.all(refused)

    // A context that exists but carries no domain is the same deployment.
    const withoutService = {
      deps: { ctx: { get: () => undefined } },
      exec: { signal: new AbortController().signal },
    } as unknown as ReadContext
    const plan = parse(`${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH}`)
    if (plan === undefined) throw new Error('expected a global plan')
    await expect(globalReadResource.read(plan, withoutService)).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: GLOBAL_REASON_STORAGE_UNAVAILABLE },
    })
  })

  it('refuses an address the domain does not hold', async () => {
    const plan = parse(`${GLOBAL_ROOT}/${SKILL_PATH}`)
    if (plan === undefined) throw new Error('expected a global plan')

    await expect(globalReadResource.read(plan, contextWith({}))).rejects.toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('not stored in the global layer'),
    })
  })

  it('narrows only its own text values', async () => {
    const plan = parse(`${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH}`)
    if (plan === undefined) throw new Error('expected a global plan')
    const value = await readText(plan, contextWith(RECORDS))

    expect(globalReadResource.narrow(value as unknown as JsonValue, plan)).toEqual(value)
    expect(
      globalReadResource.narrow(
        { ...value, content_type: 'application/json' } as unknown as JsonValue,
        plan,
      ),
    ).toBeUndefined()
    expect(
      globalReadResource.narrow({ ...value, version: 'v1' } as unknown as JsonValue, plan),
    ).toBeUndefined()
  })
})
