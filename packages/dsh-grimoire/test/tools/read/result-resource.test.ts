/**
 * `read res://result/<id>`: the adapter resolves an id only for the Agent that
 * owns it, applies the shared line window, and never invents missing content.
 */
import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ResultStore } from '#src/results/store'
import { prepareResultText } from '#src/results/preview'
import { resultReadResource } from '#src/tools/read/resources/result'
import type { ReadContext, ReadResultValue, ResultReadPlan } from '#src/tools/read/types'

const AGENT = { id: 'agent-a' } as unknown as ToolRunContext['agent']

function target(uri: string, selector?: string) {
  return {
    uri,
    base: selector === undefined ? uri : uri.slice(0, -selector.length),
    ...(selector === undefined ? {} : { selector }),
    offset: 1,
    limit: 2000,
  }
}

function context(results: ResultStore, agent: ToolRunContext['agent'] = AGENT): ReadContext {
  return {
    deps: {} as ReadContext['deps'],
    exec: { signal: new AbortController().signal, agent } as ToolRunContext,
    results,
  }
}

function planOf(uri: string, selector?: string): ResultReadPlan {
  const full = selector === undefined ? uri : `${uri}${selector}`
  const plan = resultReadResource.parse(target(full, selector))
  if (plan === undefined) throw new Error(`${uri} is not a result resource`)
  return plan
}

function textOf(value: ReadResultValue): string {
  if (!('lines' in value)) throw new Error('expected a text window')
  return value.lines.map((line) => line.text).join('\n')
}

describe('result resource', () => {
  it('reads the stored text through the shared selector', () => {
    const results = new ResultStore()
    const saved = results.save('agent-a', 'one\ntwo\nthree')
    const plan = planOf(`res://result/${saved.id}`, ':2-3')
    const value = resultReadResource.read(plan, context(results)) as ReadResultValue
    expect(textOf(value)).toBe('two\nthree')
    expect(value).toMatchObject({
      path: `res://result/${saved.id}`,
      offset: 2,
      totalLines: 3,
      content_type: 'text/plain',
    })
  })

  it('wraps a line wider than the read cap so the snapshot stays reachable', () => {
    const results = new ResultStore()
    const prepared = prepareResultText('x'.repeat(400 * 1024))
    const saved = results.save('agent-a', prepared)
    const plan = planOf(`res://result/${saved.id}`, ':1-2')
    const value = resultReadResource.read(plan, context(results)) as ReadResultValue
    expect(value).toMatchObject({ totalLines: 50 })
    expect('lines' in value ? value.lines : []).toHaveLength(2)
  })

  it('refuses a missing, expired, or foreign snapshot without inventing content', () => {
    const results = new ResultStore()
    const saved = results.save('agent-a', 'secret')
    expect(() => resultReadResource.read(planOf('res://result/missing'), context(results))).toThrow(
      expect.objectContaining({ code: 'path_invalid' }),
    )
    expect(() =>
      resultReadResource.read(
        planOf(`res://result/${saved.id}`),
        context(results, { id: 'agent-b' } as unknown as ToolRunContext['agent']),
      ),
    ).toThrow(expect.objectContaining({ code: 'path_invalid' }))
  })

  it('rejects :img as a non-line selector', () => {
    const results = new ResultStore()
    const saved = results.save('agent-a', 'image?')
    expect(() =>
      resultReadResource.read(planOf(`res://result/${saved.id}`, ':img'), context(results)),
    ).toThrow(expect.objectContaining({ code: 'path_invalid' }))
  })
})
