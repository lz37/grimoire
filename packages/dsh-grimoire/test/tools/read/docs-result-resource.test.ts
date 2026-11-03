/**
 * The documentation and result-snapshot adapters, as the dispatcher calls them.
 *
 * These are the two readable resources that need no node, so the contract under
 * test is purely local: which addresses each adapter owns, what it refuses, and
 * how the shared windowing layer turns compiled text into a window. Result
 * snapshots are store-backed too, so this file covers their address shape and
 * the absent-store refusal; the live store path has its own test.
 */
import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { docsReadResource } from '#src/tools/read/resources/docs'
import { resultReadResource } from '#src/tools/read/resources/result'
import type {
  ReadContext,
  ReadPlan,
  ReadResource,
  ReadTarget,
  TextReadValue,
} from '#src/tools/read/types'

const CONTEXT = {
  deps: {},
  exec: { signal: new AbortController().signal },
} as unknown as ReadContext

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

/** Run a call that must fail synchronously and return its error for inspection. */
function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

/** Read one parsed plan, asserting the adapter produced a text window. */
function readText<Plan extends ReadPlan>(
  resource: Pick<ReadResource<Plan>, 'read'>,
  plan: Plan,
): TextReadValue {
  const value = resource.read(plan, CONTEXT)
  if (value === null || typeof value !== 'object') throw new Error('expected a read window')
  return value as TextReadValue
}

describe('docs read resource', () => {
  it('owns only the exact documentation root', () => {
    expect(docsReadResource.root).toBe('res://docs')
    expect(docsReadResource.parse(target('res://docs'))).toMatchObject({
      kind: 'docs',
      uri: 'res://docs',
      offset: 1,
      limit: 2000,
    })
    expect(docsReadResource.parse(target('res://docs/index'))).toMatchObject({ kind: 'docs' })
    expect(docsReadResource.parse(target('res://docsify/index'))).toBeUndefined()
    expect(docsReadResource.parse(target('res://fs/alpha/abs/tmp/none'))).toBeUndefined()
    expect(docsReadResource.parse(target('res://result/abc'))).toBeUndefined()
  })

  it('reads the index as text/plain inside the caller window', () => {
    const plan = docsReadResource.parse(target('res://docs', { limit: 5 }))
    if (plan === undefined) throw new Error('expected a docs plan')

    const value = readText(docsReadResource, plan)
    expect(value.content_type).toBe('text/plain')
    expect(value.path).toBe('res://docs')
    expect(value.offset).toBe(1)
    expect(value.lines).toHaveLength(5)
    expect(value.lines[0]?.number).toBe(1)
    expect(value.totalLines).toBeGreaterThan(5)
  })

  it('applies a selector to the window without changing totalLines', () => {
    const wholePlan = docsReadResource.parse(target('res://docs'))
    const selectedPlan = docsReadResource.parse(target('res://docs:2-4', { selector: ':2-4' }))
    if (wholePlan === undefined || selectedPlan === undefined) {
      throw new Error('expected docs plans')
    }

    const whole = readText(docsReadResource, wholePlan)
    const selected = readText(docsReadResource, selectedPlan)
    expect(selected.path).toBe('res://docs')
    expect(selected.lines).toEqual(whole.lines.slice(1, 4))
    expect(selected.totalLines).toBe(whole.totalLines)
    expect(docsReadResource.selected?.(selectedPlan)).toBe(true)
    expect(docsReadResource.selected?.(wholePlan)).toBe(false)
  })

  it('rejects an unknown document instead of probing a filesystem', () => {
    const plan = docsReadResource.parse(target('res://docs/definitely-not-a-document'))
    if (plan === undefined) throw new Error('expected a docs plan')

    expect(thrown(() => docsReadResource.read(plan, CONTEXT))).toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('unknown built-in document'),
    })
  })

  it('narrows only its own text values', () => {
    const plan = docsReadResource.parse(target('res://docs'))
    if (plan === undefined) throw new Error('expected a docs plan')
    const value = readText(docsReadResource, plan)

    expect(docsReadResource.narrow(value as unknown as JsonValue, plan)).toEqual(value)
    expect(
      docsReadResource.narrow(
        { ...value, content_type: 'application/json' } as unknown as JsonValue,
        plan,
      ),
    ).toBeUndefined()
    expect(
      docsReadResource.narrow({ ...value, version: 'v1' } as unknown as JsonValue, plan),
    ).toBeUndefined()
  })
})

describe('result read resource', () => {
  it('owns exactly one non-empty id segment', () => {
    expect(resultReadResource.root).toBe('res://result')
    expect(resultReadResource.parse(target('res://result/abc123'))).toMatchObject({
      kind: 'result',
      id: 'abc123',
      uri: 'res://result/abc123',
    })
    for (const uri of [
      'res://result',
      'res://result/',
      'res://result/a/b',
      'res://result/.',
      'res://result/..',
    ]) {
      expect(resultReadResource.parse(target(uri))).toBeUndefined()
    }
    expect(resultReadResource.parse(target('res://docs'))).toBeUndefined()
  })

  it('keeps the selector on the plan for the shared window', () => {
    const plan = resultReadResource.parse(target('res://result/abc:2-4', { selector: ':2-4' }))
    expect(plan).toMatchObject({
      kind: 'result',
      id: 'abc',
      uri: 'res://result/abc',
      selector: ':2-4',
    })
  })

  it('fails loudly when no Agent-scoped store is attached', () => {
    const plan = resultReadResource.parse(target('res://result/abc'))
    if (plan === undefined) throw new Error('expected a result plan')

    expect(thrown(() => resultReadResource.read(plan, CONTEXT))).toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('without an Agent-scoped result store'),
    })
  })

  it('narrows a replayed text value with the shared text validator', () => {
    const plan = resultReadResource.parse(target('res://result/abc'))
    if (plan === undefined) throw new Error('expected a result plan')

    const value = {
      path: 'res://result/abc',
      offset: 1,
      lines: [],
      totalLines: 0,
      content_type: 'text/plain',
    } as JsonValue
    expect(resultReadResource.narrow(value, plan)).toMatchObject({
      path: 'res://result/abc',
      content_type: 'text/plain',
    })
  })
})
