import { describe, expect, it } from 'vitest'
import { SigilError, NodeRegistry } from 'sigil'
import { planSearchScopes, type SearchScopeConfig } from '#src/tools/search/scope'
import { WorkspaceCatalog } from '#src/resources/workspace-catalog'

const AT = new Date('2026-10-29T00:00:00.000Z')

/** Admit one node, optionally marking it offline at the same instant. */
function admit(registry: NodeRegistry, name: string, online = true, nodeId = `node-${name}`): void {
  const result = registry.admit(
    {
      node_id: nodeId,
      name,
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    AT,
  )
  if (!result.ok) throw new Error(result.reason)
  if (!online) registry.markOffline(nodeId, result.generation, AT)
}

/** Budget with a disabled fractional cap unless a test opts in. */
function config(overrides: Partial<SearchScopeConfig> = {}): SearchScopeConfig {
  return { maxMachines: 8, fraction: null, maxRootsPerMachine: 4, ...overrides }
}

/** Mirror one node's workspace names, each rooted at a deterministic path. */
function workspaces(
  catalog: WorkspaceCatalog,
  node: string,
  nodeId: string,
  names: readonly string[],
): void {
  catalog.replace(
    node,
    nodeId,
    names.map((name) => ({ name, path: `/srv/${node}/${name}` })),
  )
}

/** Two online nodes with mirrored workspaces, and no abs roots involved. */
function fixture(): { registry: NodeRegistry; catalog: WorkspaceCatalog } {
  const registry = new NodeRegistry()
  admit(registry, 'alpha')
  admit(registry, 'beta')
  const catalog = new WorkspaceCatalog()
  workspaces(catalog, 'alpha', 'node-alpha', ['proj', 'sandbox'])
  workspaces(catalog, 'beta', 'node-beta', ['proj'])
  return { registry, catalog }
}

/** The failure a scope raises, narrowed to the wire-coded error. */
function refusal(run: () => unknown): SigilError {
  try {
    run()
  } catch (error) {
    if (error instanceof SigilError) return error
    throw error
  }
  throw new Error('expected the scope to be refused')
}

/** The machine-readable hint a refusal carries, or `''` when it carries none. */
function hintOf(failure: SigilError): string {
  const data: unknown = failure.data
  if (data === null || typeof data !== 'object' || !('hint' in data)) return ''
  return typeof data.hint === 'string' ? data.hint : ''
}

describe('scope expansion', () => {
  it('expands node and workspace wildcards over the registry and the mirror', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    admit(registry, 'beta')
    admit(registry, 'gamma', false)
    const catalog = new WorkspaceCatalog()
    workspaces(catalog, 'alpha', 'node-alpha', ['proj', 'sandbox'])
    workspaces(catalog, 'beta', 'node-beta', ['proj'])
    workspaces(catalog, 'gamma', 'node-gamma', ['proj'])

    const plan = planSearchScopes('res://fs/*/ws/*', registry, catalog, config())

    // Offline gamma is still a planned root: the fan-out reports it as skipped.
    expect(plan.roots).toEqual([
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: true,
      },
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        workspace: 'sandbox',
        path: '.',
        fromWorkspaceWildcard: true,
      },
      {
        node: 'beta',
        nodeId: 'node-beta',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: true,
      },
      {
        node: 'gamma',
        nodeId: 'node-gamma',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: true,
      },
    ])
    expect(plan.matchedMachines).toBe(3)
    expect(plan.onlineMachines).toBe(2)
    expect(plan.limit).toBe(8)
  })

  it('copies the literal tail after a workspace wildcard to every root', () => {
    const { registry, catalog } = fixture()

    const plan = planSearchScopes('res://fs/*/ws/*/src/api', registry, catalog, config())

    expect(plan.roots.map((root) => [root.node, root.workspace, root.path])).toEqual([
      ['alpha', 'proj', 'src/api'],
      ['alpha', 'sandbox', 'src/api'],
      ['beta', 'proj', 'src/api'],
    ])
  })

  it('plans an exact workspace even when the mirror has never heard of it', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    const catalog = new WorkspaceCatalog()

    const tailed = planSearchScopes('res://fs/alpha/ws/proj/src/api', registry, catalog, config())
    expect(tailed.roots).toEqual([
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        workspace: 'proj',
        path: 'src/api',
        fromWorkspaceWildcard: false,
      },
    ])
    expect(tailed.matchedMachines).toBe(1)

    const rooted = planSearchScopes('res://fs/alpha/ws/proj/', registry, catalog, config())
    expect(rooted.roots).toEqual([
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: false,
      },
    ])
  })

  it('plans a literal abs root with no workspace association', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    const catalog = new WorkspaceCatalog()

    const plan = planSearchScopes('res://fs/alpha/abs/home/me/project', registry, catalog, config())

    expect(plan.roots).toEqual([
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        path: '/home/me/project',
        fromWorkspaceWildcard: false,
      },
    ])
    expect('workspace' in plan.roots[0]).toBe(false)
  })

  it('keeps a Windows drive path exactly as written', () => {
    const registry = new NodeRegistry()
    admit(registry, 'win-box', true, 'node-windows')
    const catalog = new WorkspaceCatalog()

    const plan = planSearchScopes('res://fs/win-box/abs/C:/work/x', registry, catalog, config())

    expect(plan.roots).toEqual([
      {
        node: 'win-box',
        nodeId: 'node-windows',
        path: 'C:/work/x',
        fromWorkspaceWildcard: false,
      },
    ])
  })

  it('deduplicates roots by node, workspace, and path across a scope array', () => {
    const { registry, catalog } = fixture()

    const plan = planSearchScopes(
      [
        'res://fs/alpha/ws/proj',
        'res://fs/alpha/ws/proj/',
        'res://fs/alpha/ws/proj',
        'res://fs/*/ws/proj',
      ],
      registry,
      catalog,
      config(),
    )

    expect(plan.roots).toEqual([
      {
        node: 'alpha',
        nodeId: 'node-alpha',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: false,
      },
      {
        node: 'beta',
        nodeId: 'node-beta',
        workspace: 'proj',
        path: '.',
        fromWorkspaceWildcard: false,
      },
    ])
    expect(plan.matchedMachines).toBe(2)
  })

  it('orders roots by node, then workspace, then path', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    admit(registry, 'beta')
    const catalog = new WorkspaceCatalog()

    const plan = planSearchScopes(
      [
        'res://fs/beta/ws/p',
        'res://fs/alpha/abs/z',
        'res://fs/beta/ws/a',
        'res://fs/alpha/ws/p/src',
        'res://fs/alpha/ws/p',
      ],
      registry,
      catalog,
      config(),
    )

    expect(plan.roots.map((root) => [root.node, root.workspace ?? '', root.path])).toEqual([
      ['alpha', '', '/z'],
      ['alpha', 'p', '.'],
      ['alpha', 'p', 'src'],
      ['beta', 'a', '.'],
      ['beta', 'p', '.'],
    ])
  })
})

describe('scope grammar', () => {
  it('refuses wildcards, traversal, and malformed addresses with scope_invalid', () => {
    const { registry, catalog } = fixture()

    for (const scope of [
      'res://fs/alpha/ws/proj/*',
      'res://fs/*/abs/home/x',
      'res://fs/alpha/abs/home/*/x',
      'res://fs/alpha/ws/proj/../secrets',
      'res://fs/alpha/ws/proj//src',
      'res://fs/Alpha/ws/proj',
      'res://fs/alpha',
      'res://ws/alpha/proj',
      'res://fs/*/ws/',
      '',
    ]) {
      expect(refusal(() => planSearchScopes(scope, registry, catalog, config())).code).toBe(
        'scope_invalid',
      )
    }
  })

  it('reports an exactly named unregistered node as an empty scope', () => {
    const failure = refusal(() =>
      planSearchScopes(
        'res://fs/nope/ws/proj',
        new NodeRegistry(),
        new WorkspaceCatalog(),
        config(),
      ),
    )

    expect(failure.code).toBe('scope_empty')
  })

  it('reports scope_empty when nothing matches, with the machine counts it saw', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    admit(registry, 'beta')
    const catalog = new WorkspaceCatalog()
    workspaces(catalog, 'alpha', 'node-alpha', ['proj'])

    const unmatchedNode = refusal(() =>
      planSearchScopes('res://fs/gamma-*/ws/proj', registry, catalog, config()),
    )
    expect(unmatchedNode.code).toBe('scope_empty')
    expect(unmatchedNode.data).toMatchObject({ matched_machines: 0, online_machines: 2 })
    expect(hintOf(unmatchedNode).length).toBeGreaterThan(0)

    const unmatchedWorkspace = refusal(() =>
      planSearchScopes('res://fs/beta/ws/*', registry, catalog, config()),
    )
    expect(unmatchedWorkspace.code).toBe('scope_empty')

    const noEntries = refusal(() => planSearchScopes([], registry, catalog, config()))
    expect(noEntries.code).toBe('scope_empty')
  })
})

describe('machine budget', () => {
  /** Four online nodes, none of which needs a mirrored workspace. */
  function fourOnline(): NodeRegistry {
    const registry = new NodeRegistry()
    for (const name of ['a', 'b', 'c', 'd']) admit(registry, name)
    return registry
  }

  const threeRoots = ['res://fs/a/ws/p', 'res://fs/b/ws/p', 'res://fs/c/ws/p']

  it('caps the machines at max(1, ceil(online * fraction))', () => {
    const failure = refusal(() =>
      planSearchScopes(threeRoots, fourOnline(), new WorkspaceCatalog(), config({ fraction: 0.5 })),
    )

    expect(failure.code).toBe('scope_too_broad')
    expect(failure.data).toMatchObject({ limit: 2, matched_machines: 3, online_machines: 4 })
    expect(hintOf(failure).length).toBeGreaterThan(0)
  })

  it('keeps one machine usable when the fraction would round to zero', () => {
    const plan = planSearchScopes(
      ['res://fs/a/ws/p'],
      fourOnline(),
      new WorkspaceCatalog(),
      config({ fraction: 0.1 }),
    )

    expect(plan.limit).toBe(1)
    expect(plan.matchedMachines).toBe(1)
  })

  it('disables the fractional cap with null', () => {
    const plan = planSearchScopes(
      threeRoots,
      fourOnline(),
      new WorkspaceCatalog(),
      config({ fraction: null, maxMachines: 3 }),
    )

    expect(plan.limit).toBe(3)
    expect(plan.matchedMachines).toBe(3)
  })

  it('lets the caller limit only tighten the configured budget', () => {
    const registry = fourOnline()
    const catalog = new WorkspaceCatalog()

    const tightened = refusal(() => planSearchScopes(threeRoots, registry, catalog, config(), 2))
    expect(tightened.code).toBe('scope_too_broad')
    expect(tightened.data).toMatchObject({ limit: 2, matched_machines: 3 })

    const loosened = planSearchScopes(
      ['res://fs/a/ws/p', 'res://fs/b/ws/p'],
      registry,
      catalog,
      config({ maxMachines: 2 }),
      5,
    )
    expect(loosened.limit).toBe(2)
    expect(loosened.matchedMachines).toBe(2)
  })

  it('rejects a budget that is not a positive integer', () => {
    const registry = fourOnline()
    const catalog = new WorkspaceCatalog()
    const scope = 'res://fs/a/ws/p'

    for (const run of [
      () => planSearchScopes(scope, registry, catalog, config({ maxMachines: 0 })),
      () => planSearchScopes(scope, registry, catalog, config({ maxRootsPerMachine: 0 })),
      () => planSearchScopes(scope, registry, catalog, config({ fraction: 0 })),
      () => planSearchScopes(scope, registry, catalog, config(), 0),
    ]) {
      expect(refusal(run).code).toBe('bad_frame')
    }
  })
})

describe('per-machine root budget', () => {
  it('refuses a workspace wildcard that expands past maxRootsPerMachine', () => {
    const registry = new NodeRegistry()
    admit(registry, 'alpha')
    admit(registry, 'beta')
    const catalog = new WorkspaceCatalog()
    workspaces(catalog, 'alpha', 'node-alpha', ['a', 'b', 'c', 'd', 'e'])
    workspaces(catalog, 'beta', 'node-beta', ['a'])

    const failure = refusal(() =>
      planSearchScopes('res://fs/*/ws/*', registry, catalog, config({ maxRootsPerMachine: 4 })),
    )

    expect(failure.code).toBe('scope_too_broad')
    expect(failure.data).toMatchObject({
      node: 'alpha',
      matched_roots: 5,
      limit: 8,
      matched_machines: 2,
      online_machines: 2,
    })
  })

  it('does not charge explicit roots or a literal workspace against the quota', () => {
    const registry = new NodeRegistry()
    for (const name of ['a', 'b', 'c', 'd', 'e']) admit(registry, name)
    const catalog = new WorkspaceCatalog()
    workspaces(catalog, 'a', 'node-a', ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])

    const explicit = planSearchScopes(
      ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((name) => `res://fs/a/ws/${name}`),
      registry,
      catalog,
      config({ maxRootsPerMachine: 2 }),
    )
    expect(explicit.roots).toHaveLength(6)
    expect(explicit.matchedMachines).toBe(1)

    const literalWorkspace = planSearchScopes(
      'res://fs/*/ws/proj',
      registry,
      catalog,
      config({ maxRootsPerMachine: 1 }),
    )
    expect(literalWorkspace.roots).toHaveLength(5)
    expect(literalWorkspace.roots.every((root) => !root.fromWorkspaceWildcard)).toBe(true)
  })
})
