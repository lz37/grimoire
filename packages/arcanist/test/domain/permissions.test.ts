import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import {
  assertPermissionsSubset,
  assertTargetAllowed,
  authorizeTarget,
  evaluateTarget,
  isPermissionsSubset,
  parsePermissions,
} from '#arcanist/domain/permissions'
import { parseTarget } from '#arcanist/domain/target'

import type { Permissions } from '#arcanist/domain/permissions'
import type { WorkspaceLocator } from '#arcanist/domain/target'

/** proj and secret are open on dev; dup is reported by two nodes. */
const open: WorkspaceLocator = {
  locate: (workspace) => {
    if (workspace === 'proj' || workspace === 'secret') {
      return { kind: 'unique', node: 'dev', path: `/srv/dev/${workspace}` }
    }
    if (workspace === 'dup') return { kind: 'ambiguous', nodes: ['alpha', 'beta'] }
    return { kind: 'unknown' }
  },
}

/** No workspace is open anywhere. */
const empty: WorkspaceLocator = { locate: () => ({ kind: 'unknown' }) }

function perms(allow?: readonly string[], deny?: readonly string[]): Permissions {
  return {
    ...(allow === undefined ? {} : { allow: allow.map((rule) => parseTarget(rule)) }),
    ...(deny === undefined ? {} : { deny: deny.map((rule) => parseTarget(rule)) }),
  }
}

function failure(run: () => unknown): CoreError {
  try {
    run()
  } catch (error) {
    if (error instanceof CoreError) return error
    throw error
  }
  throw new Error('expected a CoreError')
}

describe('parsePermissions', () => {
  it('keeps an omitted allow list distinct from an empty one', () => {
    expect(parsePermissions({})).toEqual({})
    expect(parsePermissions({ allow: [] })).toEqual({ allow: [] })
    expect(parsePermissions({ deny: [] })).toEqual({ deny: [] })
    expect(parsePermissions({ allow: ['node:dev'], deny: ['ws:secret'] })).toEqual({
      allow: [{ kind: 'node', node: 'dev' }],
      deny: [{ kind: 'workspace', workspace: 'secret' }],
    })
  })

  it('rejects a non-closed object and malformed items', () => {
    for (const value of [null, 'allow', [], { nodes: ['dev'] }, { global: true }]) {
      const error = failure(() => parsePermissions(value))
      expect(error.code).toBe('target_invalid')
      expect(error.data).toMatchObject({ reason: 'malformed_permissions' })
    }

    for (const value of [{ allow: 'node:dev' }, { allow: ['node:'] }, { deny: [42] }]) {
      expect(failure(() => parsePermissions(value)).code).toBe('target_invalid')
    }
  })
})

describe('evaluateTarget', () => {
  it('lets deny win over allow', () => {
    const permissions = perms(['node:dev'], ['ws:secret'])

    expect(evaluateTarget(permissions, parseTarget('node:dev'), 'dev')).toBe('allow')
    expect(evaluateTarget(permissions, parseTarget('ws:proj'), 'dev')).toBe('allow')
    expect(evaluateTarget(permissions, parseTarget('ws:secret'), 'dev')).toBe('deny')

    const error = failure(() => assertTargetAllowed(permissions, parseTarget('ws:secret'), 'dev'))
    expect(error.code).toBe('target_denied')
  })

  it('lets a node rule cover its whole subtree, node layer included', () => {
    const permissions = perms(['node:dev'])

    expect(evaluateTarget(permissions, parseTarget('node:dev'))).toBe('allow')
    expect(evaluateTarget(permissions, parseTarget('ws:proj'), 'dev')).toBe('allow')
    expect(evaluateTarget(permissions, parseTarget('ws:proj'), 'prod')).toBe('deny')
    expect(evaluateTarget(permissions, parseTarget('node:prod'))).toBe('deny')
    expect(evaluateTarget(permissions, parseTarget('global'))).toBe('deny')
  })

  it('treats global as independent of node and workspace rules', () => {
    expect(evaluateTarget(perms(['global']), parseTarget('global'))).toBe('allow')
    expect(evaluateTarget(perms(['global']), parseTarget('node:dev'))).toBe('deny')
    expect(evaluateTarget(perms(['global']), parseTarget('ws:proj'), 'dev')).toBe('deny')

    expect(evaluateTarget(perms(['node:dev']), parseTarget('global'))).toBe('deny')
    expect(evaluateTarget(perms(undefined, ['global']), parseTarget('global'))).toBe('deny')
    expect(evaluateTarget(perms(undefined, ['global']), parseTarget('node:dev'))).toBe('allow')
  })

  it('treats an empty allow list as nothing allowed and an omitted one as everything', () => {
    expect(evaluateTarget(perms([]), parseTarget('global'))).toBe('deny')
    expect(evaluateTarget(perms([]), parseTarget('node:dev'))).toBe('deny')
    expect(evaluateTarget(perms([]), parseTarget('ws:proj'), 'dev')).toBe('deny')

    expect(evaluateTarget(perms(), parseTarget('global'))).toBe('allow')
    expect(evaluateTarget(perms(), parseTarget('node:dev'))).toBe('allow')
    expect(evaluateTarget(perms(), parseTarget('ws:proj'), 'dev')).toBe('allow')
  })

  it('denies a node subtree through deny without touching other nodes', () => {
    const permissions = perms(undefined, ['node:prod'])

    expect(evaluateTarget(permissions, parseTarget('ws:proj'), 'prod')).toBe('deny')
    expect(evaluateTarget(permissions, parseTarget('node:prod'))).toBe('deny')
    expect(evaluateTarget(permissions, parseTarget('ws:proj'), 'dev')).toBe('allow')
  })

  it('stays undecided when a node-scoped rule meets an unknown workspace node', () => {
    expect(evaluateTarget(perms(['node:dev']), parseTarget('ws:proj'))).toBe('unresolved')
    expect(evaluateTarget(perms(undefined, ['node:prod']), parseTarget('ws:proj'))).toBe(
      'unresolved',
    )
    expect(evaluateTarget(perms(['ws:proj'], ['node:prod']), parseTarget('ws:proj'))).toBe(
      'unresolved',
    )

    // A rule that names the workspace settles it without any node identity.
    expect(evaluateTarget(perms(['ws:proj']), parseTarget('ws:proj'))).toBe('allow')
    expect(evaluateTarget(perms(undefined, ['ws:proj']), parseTarget('ws:proj'))).toBe('deny')
  })
})

describe('authorizeTarget', () => {
  it('returns the resolved form for each kind', () => {
    expect(authorizeTarget(perms(), parseTarget('global'), empty)).toEqual({ kind: 'global' })
    expect(authorizeTarget(perms(), parseTarget('node:dev'), empty)).toEqual({
      kind: 'node',
      node: 'dev',
    })
    expect(authorizeTarget(perms(), parseTarget('ws:proj'), open)).toEqual({
      kind: 'workspace',
      node: 'dev',
      workspace: 'proj',
    })
  })

  it('answers a denied target identically whether or not it exists', () => {
    const permissions = perms(undefined, ['ws:secret'])

    const existing = failure(() => authorizeTarget(permissions, parseTarget('ws:secret'), open))
    const missing = failure(() => authorizeTarget(permissions, parseTarget('ws:secret'), empty))

    expect(existing.code).toBe('target_denied')
    expect(missing.code).toBe('target_denied')
    expect(missing.message).toBe(existing.message)
    expect(missing.data).toEqual(existing.data)
  })

  it('fails closed for an unknown workspace under a node-scoped rule', () => {
    // Both cases are a refusal with the same shape, so existence never shows.
    const existing = failure(() =>
      authorizeTarget(perms(['node:dev'], ['node:dev']), parseTarget('ws:secret'), open),
    )
    const missing = failure(() =>
      authorizeTarget(perms(['node:dev'], ['node:dev']), parseTarget('ws:secret'), empty),
    )

    expect(existing.code).toBe('target_denied')
    expect(missing.code).toBe('target_denied')
    expect(missing.message).toBe(existing.message)
    expect(missing.data).toEqual(existing.data)
  })

  it('reports an unknown workspace only to a caller already authorized to it', () => {
    const error = failure(() => authorizeTarget(perms(['ws:proj']), parseTarget('ws:proj'), empty))
    expect(error.code).toBe('target_invalid')
    expect(error.data).toMatchObject({ reason: 'workspace_unknown', workspace: 'proj' })
  })

  it('refuses an ambiguous workspace for a global or node-scoped allow', () => {
    const error = failure(() => authorizeTarget(perms(), parseTarget('ws:dup'), open))
    expect(error.code).toBe('target_invalid')
    expect(error.data).toEqual({
      reason: 'workspace_ambiguous',
      workspace: 'dup',
      nodes: ['alpha', 'beta'],
    })

    // No node identity is decided for an ambiguous name, so a node-scoped allow
    // cannot prove anything and the answer is a uniform refusal.
    expect(
      failure(() => authorizeTarget(perms(['node:alpha']), parseTarget('ws:dup'), open)).code,
    ).toBe('target_denied')
  })

  it('keeps the refusal shape identical between ambiguous and hidden workspaces', () => {
    const ambiguous = failure(() =>
      authorizeTarget(perms(undefined, ['node:dev']), parseTarget('ws:dup'), open),
    )
    const hidden = failure(() =>
      authorizeTarget(perms(undefined, ['node:dev']), parseTarget('ws:secret'), open),
    )

    expect(ambiguous.code).toBe('target_denied')
    expect(hidden.code).toBe('target_denied')
    expect(ambiguous.data).toEqual({ target: 'ws:dup' })
    expect(hidden.data).toEqual({ target: 'ws:secret' })
  })
})

describe('permission subsets', () => {
  it('accepts a child that narrows allow and shrinks further with deny', () => {
    expect(isPermissionsSubset(perms(), perms(['node:dev']))).toBe(true)
    expect(isPermissionsSubset(perms(['node:dev']), perms(['node:dev']))).toBe(true)
    expect(isPermissionsSubset(perms(['node:dev']), perms(['node:dev'], ['ws:secret']))).toBe(true)
    expect(isPermissionsSubset(perms(['node:dev']), perms([]))).toBe(true)
    expect(isPermissionsSubset(perms(), perms())).toBe(true)
    expect(
      isPermissionsSubset(perms(undefined, ['node:prod']), perms(undefined, ['node:prod'])),
    ).toBe(true)
    expect(
      isPermissionsSubset(
        perms(undefined, ['node:prod']),
        perms(undefined, ['node:prod', 'node:dev']),
      ),
    ).toBe(true)
  })

  it('rejects a child that widens allow', () => {
    const error = failure(() => assertPermissionsSubset(perms(['node:dev']), perms()))
    expect(error.code).toBe('target_denied')
    expect(error.data).toMatchObject({ reason: 'permissions_not_subset' })

    expect(isPermissionsSubset(perms(['node:dev']), perms(['node:other']))).toBe(false)
    expect(isPermissionsSubset(perms(['node:dev']), perms(['node:dev', 'node:prod']))).toBe(false)
    expect(isPermissionsSubset(perms([]), perms(['global']))).toBe(false)
    expect(isPermissionsSubset(perms(['global']), perms(['node:dev']))).toBe(false)
  })

  it('rejects a child that cannot drop a parent deny', () => {
    const parent = perms(['node:dev'], ['ws:secret'])

    expect(failure(() => assertPermissionsSubset(parent, perms(['node:dev']))).code).toBe(
      'target_denied',
    )
    expect(isPermissionsSubset(parent, perms(['node:dev'], ['ws:secret']))).toBe(true)
    expect(isPermissionsSubset(parent, perms(['node:dev'], ['ws:secret', 'node:dev']))).toBe(true)
  })

  it('requires the parent to name a workspace the child narrows to', () => {
    // A node-scoped parent cannot vouch for one workspace name: the name is what
    // the child holds, and it is not covered by a node rule on its own.
    expect(isPermissionsSubset(perms(['node:dev']), perms(['ws:proj']))).toBe(false)
    expect(isPermissionsSubset(perms(['node:dev', 'ws:proj']), perms(['ws:proj']))).toBe(true)
    expect(isPermissionsSubset(perms(['ws:proj']), perms(['ws:proj']))).toBe(true)
    expect(isPermissionsSubset(perms(['ws:proj']), perms(['ws:other']))).toBe(false)
  })

  it('treats an empty child allow list as the smallest possible grant', () => {
    expect(isPermissionsSubset(perms(undefined, ['node:dev']), perms([]))).toBe(true)
    expect(isPermissionsSubset(perms([], []), perms([]))).toBe(true)
  })
})
