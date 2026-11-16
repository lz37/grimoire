import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { formatTarget, parseTarget, selectTarget } from '#arcanist/domain/target'

function failure(run: () => unknown): CoreError {
  try {
    run()
  } catch (error) {
    if (error instanceof CoreError) return error
    throw error
  }
  throw new Error('expected a CoreError')
}

describe('parseTarget', () => {
  it('round-trips the three target forms', () => {
    for (const text of ['global', 'node:dev', 'ws:proj']) {
      expect(formatTarget(parseTarget(text))).toBe(text)
    }

    expect(parseTarget('global')).toEqual({ kind: 'global' })
    expect(parseTarget('node:dev')).toEqual({ kind: 'node', node: 'dev' })
    expect(parseTarget('ws:proj')).toEqual({ kind: 'workspace', workspace: 'proj' })
  })

  it('rejects unknown prefixes, empty names, and names outside the registry alphabet', () => {
    const invalid = [
      '',
      'global ',
      'GLOBAL',
      'node',
      'node:',
      'ws:',
      'workspace:proj',
      'nodes:dev',
      'node:Dev',
      'node:dev/extra',
      'node:dev:x',
      'ws:my project',
      'ws:.',
      'node:..',
      42,
      null,
      undefined,
      {},
    ]

    for (const value of invalid) {
      const error = failure(() => parseTarget(value))
      expect(error.code).toBe('target_invalid')
      expect(error.data).toMatchObject({ reason: 'malformed_target' })
    }
  })

  it('refuses the reserved global name as a node', () => {
    expect(failure(() => parseTarget('node:global')).code).toBe('target_invalid')
    // A workspace may still be named global; only the node alias is reserved.
    expect(parseTarget('ws:global')).toEqual({ kind: 'workspace', workspace: 'global' })
  })

  it('refuses a kind the caller does not allow', () => {
    expect(parseTarget('node:dev', ['node', 'workspace'])).toEqual({ kind: 'node', node: 'dev' })

    const global = failure(() => parseTarget('global', ['node', 'workspace']))
    expect(global.code).toBe('target_invalid')
    expect(global.data).toMatchObject({ reason: 'kind_not_allowed', kind: 'global' })

    expect(failure(() => parseTarget('node:dev', ['workspace'])).code).toBe('target_invalid')
  })
})

describe('selectTarget', () => {
  it('uses the explicit target and ignores the default entirely', () => {
    const fallback = parseTarget('node:dev')

    expect(selectTarget('ws:proj', fallback)).toEqual({ kind: 'workspace', workspace: 'proj' })
    expect(selectTarget('global', fallback)).toEqual({ kind: 'global' })
    expect(selectTarget('node:other', fallback)).toEqual({ kind: 'node', node: 'other' })
  })

  it('falls back only when no explicit target was passed', () => {
    expect(selectTarget(undefined, parseTarget('ws:proj'))).toEqual({
      kind: 'workspace',
      workspace: 'proj',
    })
  })

  it('refuses to run when neither side names a target', () => {
    const error = failure(() => selectTarget(undefined, undefined))
    expect(error.code).toBe('target_invalid')
    expect(error.data).toMatchObject({ reason: 'target_missing' })
  })

  it('applies the call kind restriction to the value it actually uses', () => {
    const workspaceOnly = ['workspace'] as const

    // An explicit target is a whole replacement, so a global default cannot
    // rescue an explicit node target the call does not accept.
    expect(failure(() => selectTarget('node:dev', parseTarget('global'), workspaceOnly)).code).toBe(
      'target_invalid',
    )
    expect(failure(() => selectTarget(undefined, parseTarget('global'), workspaceOnly)).code).toBe(
      'target_invalid',
    )

    expect(selectTarget('ws:proj', parseTarget('global'), workspaceOnly)).toEqual({
      kind: 'workspace',
      workspace: 'proj',
    })
  })
})
