import { OutcomeError } from 'arcanist'
import type { Advisory } from 'arcanist'
import { describe, expect, it } from 'vitest'

function advisory(kind: string, order: number): Advisory {
  return { kind, order, render: () => `${kind} hint`, fields: () => ({ kind }) }
}

describe('OutcomeError', () => {
  it('keeps the code, the data, and the cause', () => {
    const cause = new Error('socket closed')
    const error = new OutcomeError('node_offline', 'dev is offline', { node: 'dev' }, [], { cause })

    expect(error.code).toBe('node_offline')
    expect(error.data).toEqual({ node: 'dev' })
    expect(error.cause).toBe(cause)
    expect(error.name).toBe('OutcomeError')
  })

  it('sorts a copy of the suggestions and renders them in that order', () => {
    const frozen = Object.freeze([advisory('stopped', 1), advisory('more', 0)])
    const error = new OutcomeError('ceiling', 'stopped', undefined, frozen)

    expect(error.advice()).toEqual(['more hint', 'stopped hint'])
    // The caller's list is untouched.
    expect(frozen[0]?.kind).toBe('stopped')
  })
})
