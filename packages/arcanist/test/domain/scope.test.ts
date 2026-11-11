import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { resolveScope } from '#arcanist/domain/scope'

import type { Bindings } from '#arcanist/domain/scope'

const bindings: Bindings = {
  nodesFor: (workspace) => {
    if (workspace === 'proj') return ['dev']
    if (workspace === 'dup') return ['a', 'b']
    return []
  },
  root: (node, workspace) => `/roots/${node}/${workspace}`,
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return error instanceof CoreError ? error.code : 'not-core'
  }
}

describe('resolveScope', () => {
  it('uses explicit fields before the anchor', () => {
    expect(
      resolveScope({ node: 'x', workspace: 'w' }, { node: 'y', workspace: 'z' }, bindings),
    ).toEqual({
      node: 'x',
      workspace: 'w',
      root: '/roots/x/w',
    })
  })

  it('falls back to the anchor', () => {
    expect(resolveScope({}, { node: 'dev', workspace: 'proj' }, bindings)).toEqual({
      node: 'dev',
      workspace: 'proj',
      root: '/roots/dev/proj',
    })
  })

  it('resolves a workspace-only call to the unique node', () => {
    expect(resolveScope({ workspace: 'proj' }, {}, bindings)).toEqual({
      node: 'dev',
      workspace: 'proj',
      root: '/roots/dev/proj',
    })
  })

  it('reports ws_ambiguous when several nodes hold the workspace', () => {
    expect(codeOf(() => resolveScope({ workspace: 'dup' }, {}, bindings))).toBe('ws_ambiguous')
  })

  it('reports ws_unknown when no node holds the workspace', () => {
    expect(codeOf(() => resolveScope({ workspace: 'missing' }, {}, bindings))).toBe('ws_unknown')
  })

  it('requires a node when neither side names one', () => {
    expect(codeOf(() => resolveScope({}, {}, bindings))).toBe('node_required')
  })

  it('keeps root undefined for a node-only call', () => {
    expect(resolveScope({ node: 'dev' }, {}, bindings)).toEqual({
      node: 'dev',
      workspace: undefined,
      root: undefined,
    })
  })
})
