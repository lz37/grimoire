import { describe, expect, it } from 'vitest'

import { WorkspaceCatalog } from '#arcanist/runtime/bindings'

/** One workspace descriptor as a caller would pass it. */
function ws(
  name: string,
  path = `/srv/${name}`,
  registration?: string,
): { name: string; path: string; registration?: string } {
  return { name, path, ...(registration === undefined ? {} : { registration }) }
}

describe('WorkspaceCatalog', () => {
  it('publishes every node ordered by node name and then workspace name', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('beta', 'node-b', [ws('proj'), ws('alpha')])
    catalog.replace('alpha', 'node-a', [ws('work'), ws('admin')])

    expect(catalog.list()).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'admin', path: '/srv/admin' },
      { node: 'alpha', nodeId: 'node-a', name: 'work', path: '/srv/work' },
      { node: 'beta', nodeId: 'node-b', name: 'alpha', path: '/srv/alpha' },
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj' },
    ])
    expect(catalog.list('beta')).toEqual([
      { node: 'beta', nodeId: 'node-b', name: 'alpha', path: '/srv/alpha' },
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj' },
    ])
    expect(catalog.list('gamma')).toEqual([])
  })

  it('replaces a node listing wholesale, dropping names it stopped reporting', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj'), ws('sandbox')])
    catalog.replace('alpha', 'node-a', [ws('proj', '/moved/proj')])

    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'proj', path: '/moved/proj' },
    ])
    expect(catalog.list()).toHaveLength(1)
  })

  it('adds and updates one workspace without disturbing the rest', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj'), ws('sandbox')])
    catalog.upsert('alpha', 'node-a', ws('api', '/srv/api'))
    catalog.upsert('alpha', 'node-a', ws('proj', '/elsewhere/proj'))

    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'api', path: '/srv/api' },
      { node: 'alpha', nodeId: 'node-a', name: 'proj', path: '/elsewhere/proj' },
      { node: 'alpha', nodeId: 'node-a', name: 'sandbox', path: '/srv/sandbox' },
    ])
  })

  it('drops a whole listing when a write arrives under a different identity', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj'), ws('sandbox')])
    catalog.upsert('alpha', 'node-a2', ws('only'))

    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a2', name: 'only', path: '/srv/only' },
    ])

    catalog.replace('alpha', 'node-a3', [ws('fresh')])
    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a3', name: 'fresh', path: '/srv/fresh' },
    ])
  })

  it('removes one workspace, drops an emptied node, and ignores unknown names', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj'), ws('sandbox')])
    catalog.replace('beta', 'node-b', [ws('proj')])

    catalog.remove('alpha', 'missing')
    catalog.remove('gamma', 'proj')
    catalog.remove('alpha', 'proj')
    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'sandbox', path: '/srv/sandbox' },
    ])

    catalog.remove('alpha', 'sandbox')
    expect(catalog.list('alpha')).toEqual([])
    expect(catalog.list()).toEqual([
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj' },
    ])
  })

  it('removeByIdentity drops only the reported node identity, never an alias', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj', '/srv/proj', 'reg-a'), ws('sandbox')])
    // The same identity can still be mirrored under an alias it no longer uses;
    // a late release answers for the identity, so both aliases lose the name.
    catalog.replace('old-alpha', 'node-a', [ws('proj', '/srv/proj', 'reg-a')])
    catalog.replace('beta', 'node-b', [ws('proj', '/srv/proj', 'reg-b')])

    catalog.removeByIdentity('node-missing', 'proj', 'reg-a')
    // Absent and stale tokens both fail safe and leave every entry in place.
    catalog.removeByIdentity('node-a', 'proj')
    catalog.removeByIdentity('node-a', 'proj', 'reg-old')
    expect(catalog.list()).toHaveLength(4)

    catalog.removeByIdentity('node-a', 'proj', 'reg-a')

    expect(catalog.list()).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'sandbox', path: '/srv/sandbox' },
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj', registration: 'reg-b' },
    ])

    catalog.removeByIdentity('node-b', 'proj', 'reg-b')
    expect(catalog.list('beta')).toEqual([])
  })

  it('clearNode forgets one node and leaves the others intact', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj')])
    catalog.replace('beta', 'node-b', [ws('proj')])

    catalog.clearNode('alpha')
    catalog.clearNode('gamma')

    expect(catalog.list('alpha')).toEqual([])
    expect(catalog.list()).toEqual([
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj' },
    ])
  })

  it('clearNodeId forgets every listing from one identity, not just one alias', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj')])
    catalog.replace('beta', 'node-b', [ws('proj')])
    // The same machine mirrored under an alias it no longer holds.
    catalog.replace('old-name', 'node-a', [ws('legacy')])

    catalog.clearNodeId('node-a')
    catalog.clearNodeId('node-missing')

    expect(catalog.list()).toEqual([
      { node: 'beta', nodeId: 'node-b', name: 'proj', path: '/srv/proj' },
    ])
  })

  it('returns snapshots that later writes never mutate', () => {
    const catalog = new WorkspaceCatalog()
    catalog.replace('alpha', 'node-a', [ws('proj')])
    const before = catalog.list('alpha')
    catalog.upsert('alpha', 'node-a', ws('proj', '/moved'))

    expect(before).toEqual([{ node: 'alpha', nodeId: 'node-a', name: 'proj', path: '/srv/proj' }])
    expect(catalog.list('alpha')).toEqual([
      { node: 'alpha', nodeId: 'node-a', name: 'proj', path: '/moved' },
    ])
  })
})
