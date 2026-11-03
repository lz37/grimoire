/**
 * The in-memory result store: private ids, per-Agent isolation, sliding TTL,
 * LRU eviction, and disposal. The clock is injected so every boundary is exact.
 */
import { describe, expect, it } from 'vitest'
import { ResultStore, ResultTooLargeError, resultUri } from '#src/results/store'

/** A store whose clock and ids are deterministic for one test. */
function store(options: { ttlMs?: number; maxBytesPerAgent?: number } = {}) {
  let now = 1_000
  let nextId = 0
  const result = new ResultStore({
    ...options,
    now: () => now,
    id: () => `id-${++nextId}`,
  })
  return {
    result,
    advance(ms: number) {
      now += ms
    },
  }
}

describe('result store', () => {
  it('returns an unguessable address and the exact text saved', () => {
    const { result } = store()
    const saved = result.save('agent-a', 'line one\nline two')
    expect(saved.id).toMatch(/^id-/)
    expect(resultUri(saved.id)).toBe(`res://result/${saved.id}`)
    expect(result.read('agent-a', saved.id)).toMatchObject({
      text: 'line one\nline two',
      bytes: 17,
    })
  })

  it('does not reveal another Agent snapshot or a missing id', () => {
    const { result } = store()
    const saved = result.save('agent-a', 'secret')
    expect(result.read('agent-b', saved.id)).toBeUndefined()
    expect(result.read('agent-a', 'missing')).toBeUndefined()
  })

  it('refreshes the sliding TTL on every read', () => {
    const clock = store({ ttlMs: 1_000 })
    const saved = clock.result.save('agent-a', 'text')
    clock.advance(900)
    expect(clock.result.read('agent-a', saved.id)).toBeDefined()
    clock.advance(900)
    expect(clock.result.read('agent-a', saved.id)).toBeDefined()
    clock.advance(1_000)
    expect(clock.result.read('agent-a', saved.id)).toBeUndefined()
  })

  it('evicts the least-recently-used snapshot when the byte cap is exceeded', () => {
    const { result } = store({ maxBytesPerAgent: 10 })
    const first = result.save('agent-a', '12345')
    const second = result.save('agent-a', '67890')
    expect(result.read('agent-a', first.id)).toBeDefined()
    const third = result.save('agent-a', 'abcde')
    expect(result.read('agent-a', first.id)).toBeDefined()
    expect(result.read('agent-a', second.id)).toBeUndefined()
    expect(result.read('agent-a', third.id)).toBeDefined()
  })

  it('refuses one snapshot larger than the whole per-Agent budget', () => {
    const { result } = store({ maxBytesPerAgent: 4 })
    expect(() => result.save('agent-a', '12345')).toThrow(ResultTooLargeError)
    expect(result.read('agent-a', 'id-1')).toBeUndefined()
  })

  it('keeps one budget per Agent and drops only the disposed Agent', () => {
    const { result } = store({ maxBytesPerAgent: 100 })
    const a = result.save('agent-a', 'a')
    const b = result.save('agent-b', 'b')
    result.disposeAgent('agent-a')
    expect(result.read('agent-a', a.id)).toBeUndefined()
    expect(result.read('agent-b', b.id)).toBeDefined()
    result.dispose()
    expect(result.read('agent-b', b.id)).toBeUndefined()
  })

  it('projects a stored value without changing the value itself', () => {
    const { result } = store()
    const value = { stdout: 'large' }
    result.remember(value, 'res://result/id-1')
    expect(result.projection(value)).toBe('res://result/id-1')
    expect(value).toEqual({ stdout: 'large' })
  })
})
