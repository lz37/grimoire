/**
 * Grant resolution: which table entry an Agent owns, which roots travel with a
 * call, and how a child grant is narrowed before it is handed to a subagent.
 *
 * The unit cases exercise the module directly; the plugin cases start the real
 * `apply` so the same table the tools read is the one the deployment supplied,
 * including the broad test default that keeps legacy tool tests addressing a
 * node without a live Agent.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { keypair } from 'sigil/testing'
import {
  asGrant,
  assertNodeGrant,
  assertProcessGrant,
  grantForAgent,
  grantNodeFor,
  grantRootsFor,
  narrowGrant,
  processCapabilitiesFor,
  type Grant,
  type GrantSubject,
  type GrantTable,
} from '#src/grant'
import { startPlugin, type PluginHost } from './support/plugin.js'

const keys = keypair()
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]
const hosts: PluginHost[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
})

/** One subject with no preset and no application grant. */
function subject(id: string): GrantSubject {
  return { id }
}

/** One subject whose session reports a preset. */
function preset(id: string, agentPreset: string): GrantSubject {
  return { id, session: { header: { agentPreset } } }
}

/** One grant with a single node and the given roots. */
function grant(roots: readonly string[], name = 'alpha'): Grant {
  return { nodes: [{ name, roots }] }
}

describe('grant shape validation', () => {
  it('accepts absolute roots and dedupes repeated ones', () => {
    expect(asGrant({ nodes: [{ name: 'alpha', roots: ['/srv', '/srv', 'C:\\work'] }] })).toEqual({
      nodes: [{ name: 'alpha', roots: ['/srv', 'C:\\work'] }],
    })
  })

  it('refuses a shape it cannot authorize from', () => {
    // Relative roots, parent segments, empty names, duplicate nodes, and
    // non-arrays are all ambiguous declarations; each must resolve to no grant,
    // never a wider one.
    expect(asGrant(undefined)).toBeUndefined()
    expect(asGrant({ nodes: 'alpha' })).toBeUndefined()
    expect(asGrant({ nodes: [{ name: '', roots: ['/'] }] })).toBeUndefined()
    expect(asGrant({ nodes: [{ name: 'alpha', roots: ['srv'] }] })).toBeUndefined()
    expect(asGrant({ nodes: [{ name: 'alpha', roots: [''] }] })).toBeUndefined()
    expect(asGrant({ nodes: [{ name: 'alpha', roots: ['/srv/../etc'] }] })).toBeUndefined()
    expect(asGrant({ nodes: [{ name: 'alpha', roots: ['C:\\work\\..\\etc'] }] })).toBeUndefined()
    expect(
      asGrant({
        nodes: [
          { name: 'alpha', roots: ['/a'] },
          { name: 'alpha', roots: ['/b'] },
        ],
      }),
    ).toBeUndefined()
  })
})

describe('grantForAgent', () => {
  const table: GrantTable = {
    default: grant(['/']),
    'preset-a': grant(['/srv']),
    'agent-a': grant(['/srv/a']),
  }

  it('keys by preset before id', () => {
    expect(grantForAgent(preset('agent-a', 'preset-a'), table)).toEqual(grant(['/srv']))
    expect(grantForAgent(subject('agent-a'), table)).toEqual(grant(['/srv/a']))
  })

  it('falls back to the id when the preset has no entry', () => {
    expect(grantForAgent(preset('agent-a', 'unknown-preset'), table)).toEqual(grant(['/srv/a']))
  })

  it('uses default for an unkeyed Agent, including one with no identity', () => {
    expect(grantForAgent(subject('agent-z'), table)).toEqual(grant(['/']))
    expect(grantForAgent(undefined, table)).toEqual(grant(['/']))
  })

  it('returns nothing without a table, and nothing for a malformed keyed entry', () => {
    expect(grantForAgent(subject('agent-a'), undefined)).toBeUndefined()
    const malformed = {
      default: grant(['/']),
      'agent-a': { nodes: 3 },
    } as unknown as GrantTable
    // The keyed entry exists, so the wider default is not used to paper over it.
    expect(grantForAgent(subject('agent-a'), malformed)).toBeUndefined()
  })
})

describe('grantRootsFor', () => {
  it('returns the roots granted for the resolved node name', () => {
    const grants: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/srv/proj'] }] } }
    expect(grantRootsFor(undefined, grants, 'alpha')).toEqual(['/srv/proj'])
  })

  it('refuses a call with no grant before it reaches a node', () => {
    expect(() => grantRootsFor(subject('a'), {}, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'no_grant' },
      }),
    )
  })

  it('refuses a node the grant does not name, and one granted no roots', () => {
    const grants: GrantTable = {
      default: {
        nodes: [
          { name: 'beta', roots: ['/srv'] },
          { name: 'gamma', roots: [] },
        ],
      },
    }
    expect(() => grantRootsFor(undefined, grants, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'node_not_granted' },
      }),
    )
    expect(() => grantRootsFor(undefined, grants, 'gamma')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'gamma', reason: 'node_not_granted' },
      }),
    )
  })
})

describe('node membership', () => {
  const grants: GrantTable = {
    'agent-a': {
      nodes: [
        { name: 'alpha', roots: [] },
        { name: 'beta', roots: ['/srv'] },
      ],
    },
  }

  it('permits a granted node with any roots, including none', () => {
    expect(grantNodeFor(preset('agent-a', 'preset-a'), grants, 'alpha')).toEqual({
      name: 'alpha',
      roots: [],
    })
    expect(() => assertNodeGrant(preset('agent-a', 'preset-a'), grants, 'alpha')).not.toThrow()
    expect(() => assertNodeGrant(preset('agent-a', 'preset-a'), grants, 'beta')).not.toThrow()
  })

  it('refuses a node the grant does not name', () => {
    expect(() => assertNodeGrant(preset('agent-a', 'preset-a'), grants, 'gamma')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'gamma', reason: 'node_not_granted' },
      }),
    )
  })

  it('refuses an Agent with no grant at all', () => {
    expect(() => grantNodeFor(subject('agent-z'), {}, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'no_grant' },
      }),
    )
  })

  it('still refuses path access to a node granted no roots', () => {
    expect(() => grantRootsFor(preset('agent-a', 'preset-a'), grants, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'node_not_granted' },
      }),
    )
  })
})

describe('narrowGrant', () => {
  const parent: Grant = {
    nodes: [
      { name: 'alpha', roots: ['/srv/proj'] },
      { name: 'beta', roots: ['/var/lib/app', 'C:\\work'] },
    ],
  }

  it('keeps only child roots inside a parent root', () => {
    const child: Grant = {
      nodes: [
        { name: 'alpha', roots: ['/srv/proj', '/srv/project', '/etc'] },
        { name: 'beta', roots: ['C:\\work\\nested'] },
      ],
    }
    expect(narrowGrant(parent, child)).toEqual({
      nodes: [
        { name: 'alpha', roots: ['/srv/proj'] },
        { name: 'beta', roots: ['C:\\work\\nested'] },
      ],
    })
  })

  it('drops a child root whose parent segment only matches a raw prefix', () => {
    const child: Grant = {
      nodes: [{ name: 'alpha', roots: ['/srv/proj/../etc', '/srv/proj/sub/../../etc'] }],
    }
    expect(narrowGrant(parent, child)).toBeUndefined()
    // A directly constructed parent cannot be used as the widening side either.
    const escapedParent: Grant = { nodes: [{ name: 'alpha', roots: ['/srv/proj/../etc'] }] }
    expect(
      narrowGrant(escapedParent, { nodes: [{ name: 'alpha', roots: ['/etc'] }] }),
    ).toBeUndefined()
  })

  it('drops nodes the parent does not hold and returns undefined when nothing remains', () => {
    const child: Grant = {
      nodes: [
        { name: 'gamma', roots: ['/'] },
        { name: 'alpha', roots: ['/other'] },
      ],
    }
    expect(narrowGrant(parent, child)).toBeUndefined()
  })

  it('intersects a subagent grant with its parent and never widens it', () => {
    const parentAgent = subject('parent')
    const grants: GrantTable = {
      parent: { nodes: [{ name: 'alpha', roots: ['/srv/parent'] }] },
      child: {
        nodes: [
          { name: 'alpha', roots: ['/srv/parent/child', '/srv/other'] },
          { name: 'beta', roots: ['/srv/parent'] },
        ],
      },
    }
    const child = { ...subject('child'), parentAgent }
    expect(grantForAgent(child, grants)).toEqual({
      nodes: [{ name: 'alpha', roots: ['/srv/parent/child'] }],
    })

    const inherited = { ...subject('inherited'), parentAgent }
    expect(grantForAgent(inherited, grants)).toEqual({
      nodes: [{ name: 'alpha', roots: ['/srv/parent'] }],
    })

    const liveChild = {
      ...subject('child'),
      session: { header: { parentSession: 'parent', origin: 'subagent' } },
      ctx: {
        agents: {
          get: (id: string) => (id === 'parent' ? parentAgent : undefined),
        },
      },
    }
    expect(grantForAgent(liveChild, grants)).toEqual({
      nodes: [{ name: 'alpha', roots: ['/srv/parent/child'] }],
    })

    const fork = {
      ...subject('fork'),
      session: { header: { parentSession: 'parent' } },
    }
    expect(grantForAgent(fork, { ...grants, fork: grant(['/srv/fork']) })).toEqual(
      grant(['/srv/fork']),
    )

    const orphan = {
      ...subject('child'),
      session: { header: { parentSession: 'gone', origin: 'subagent' } },
      ctx: { agents: { get: () => undefined } },
    }
    expect(grantForAgent(orphan, grants)).toBeUndefined()
  })
})

describe('plugin grant table', () => {
  it('does not derive a process capability from path roots', () => {
    const table: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } }
    expect(processCapabilitiesFor(undefined, table, 'alpha')).toEqual([])
    expect(() => assertProcessGrant(undefined, table, 'alpha', 'shell')).toThrowError(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'process_not_granted', capability: 'shell' },
      }),
    )
  })

  it('parses and intersects process capabilities without widening them', () => {
    const parsed = asGrant({
      nodes: [{ name: 'alpha', roots: ['/'], capabilities: ['shell', 'shell', 'mcp'] }],
    })
    expect(parsed).toEqual({
      nodes: [{ name: 'alpha', roots: ['/'], capabilities: ['shell', 'mcp'] }],
    })
    const narrowed = narrowGrant(
      { nodes: [{ name: 'alpha', roots: ['/'], capabilities: ['shell'] }] },
      { nodes: [{ name: 'alpha', roots: ['/srv'], capabilities: ['shell', 'mcp'] }] },
    )
    expect(narrowed).toEqual({
      nodes: [{ name: 'alpha', roots: ['/srv'], capabilities: ['shell'] }],
    })
  })

  it('gives every trusted node to the broad test default', async () => {
    const host = await startPlugin({ trusted: TRUSTED })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    expect(grantForAgent(agent, host.grants)).toEqual({
      nodes: [
        {
          name: 'alpha',
          roots: ['/'],
          capabilities: ['shell', 'lsp', 'mcp'],
        },
      ],
    })
    expect(grantRootsFor(agent, host.grants, 'alpha')).toEqual(['/'])
  })

  it('starts from no grant at all when the deployment says so', async () => {
    const host = await startPlugin({ trusted: TRUSTED, grants: {} })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    expect(grantForAgent(agent, host.grants)).toBeUndefined()
    expect(() => grantRootsFor(agent, host.grants, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'no_grant' },
      }),
    )
  })

  it('resolves one grant per Agent, by preset and by id', async () => {
    const grants: GrantTable = {
      'preset-a': grant(['/preset']),
      'agent-b': grant(['/b']),
      default: grant(['/default']),
    }
    const host = await startPlugin({ trusted: TRUSTED, grants })
    hosts.push(host)
    const byPreset = host.createAgent('agent-a', { agentPreset: 'preset-a' })
    const byId = host.createAgent('agent-b')
    const byDefault = host.createAgent('agent-c', { agentPreset: 'unknown-preset' })
    expect(grantRootsFor(byPreset, host.grants, 'alpha')).toEqual(['/preset'])
    expect(grantRootsFor(byId, host.grants, 'alpha')).toEqual(['/b'])
    expect(grantRootsFor(byDefault, host.grants, 'alpha')).toEqual(['/default'])
    // Two agents of the same preset share its entry; a keyed id does not.
    expect(grantForAgent(byId, host.grants)).not.toEqual(grantForAgent(byPreset, host.grants))
    expect(grantNodeFor(byId, host.grants, 'alpha')).toMatchObject({ name: 'alpha', roots: ['/b'] })
    expect(() => assertNodeGrant(byId, host.grants, 'alpha')).not.toThrow()
    expect(() => assertNodeGrant(byId, host.grants, 'beta')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'beta', reason: 'node_not_granted' },
      }),
    )
  })
})
