import { describe, expect, it, vi } from 'vitest'

import { nodeFilter, workspaceFilter } from '#arcanist/operations/access'
import { nodeSource } from '#arcanist/sources/node'
import { workspaceSource } from '#arcanist/sources/workspace'

import { makeContext } from '../support/context.js'

import type { AgentAccess } from '#arcanist/domain/access'
import type { BindingPort, NodeRegistryPort, WorkspaceSummary } from '#arcanist/ports/types'
import type { OperationContext } from '#arcanist/tools/pipeline'

function context(access: AgentAccess | undefined): OperationContext {
  return { ...makeContext({ access }), target: undefined }
}

describe('operation permission filters', () => {
  it('applies deny before allow to visible nodes', () => {
    const filter = nodeFilter(
      context({
        permissions: {
          allow: [
            { kind: 'node', node: 'dev' },
            { kind: 'node', node: 'other' },
          ],
          deny: [{ kind: 'node', node: 'dev' }],
        },
      }),
    )

    expect([filter('dev'), filter('other'), filter('secret')]).toEqual([false, true, false])
  })

  it('keeps workspace-only grants reachable while applying node deny and row rules', () => {
    const filter = workspaceFilter(
      context({
        permissions: {
          allow: [{ kind: 'workspace', workspace: 'repo' }],
          deny: [{ kind: 'node', node: 'dev' }],
        },
      }),
    )

    expect(filter.node('dev')).toBe(false)
    expect(filter.node('other')).toBe(true)
    expect(filter.workspace('dev', 'repo')).toBe(false)
    expect(filter.workspace('other', 'repo')).toBe(true)
    expect(filter.workspace('other', 'secret')).toBe(false)
  })

  it('allows a node listing for non-denied rows inside an allowed node', () => {
    const filter = workspaceFilter(
      context({
        permissions: {
          allow: [{ kind: 'node', node: 'dev' }],
          deny: [{ kind: 'workspace', workspace: 'secret' }],
        },
      }),
    )

    expect(filter.node('dev')).toBe(true)
    expect(filter.node('other')).toBe(false)
    expect(filter.workspace('dev', 'repo')).toBe(true)
    expect(filter.workspace('dev', 'secret')).toBe(false)
  })

  it('fails closed instead of turning a missing record into an empty filter', () => {
    expect(() => nodeFilter(context(undefined))).toThrow(
      expect.objectContaining({ code: 'target_denied' }),
    )
  })
})

describe('permission-filtered source pagination', () => {
  it('filters nodes before computing totals and next selectors', async () => {
    const visible = [
      { name: 'zeta', online: true },
      { name: 'dev', online: true },
    ]
    const registry: NodeRegistryPort = {
      list: async () => [...visible, { name: 'secret', online: true }],
      info: async () => undefined,
      nodeId: () => undefined,
    }
    const source = nodeSource(registry)
    const filter = nodeFilter(
      context({ permissions: { deny: [{ kind: 'node', node: 'secret' }] } }),
    )

    const produced = await source.list(['3'], filter)

    expect(produced.value).toMatchObject({
      nodes: [{ name: 'dev' }],
      total: 2,
      total_lines: 4,
      truncated: true,
      next_selector: ['4-4'],
    })
    expect(produced.text).not.toContain('secret')
    const next = await source.list(['4-4'], filter)
    expect(next.value).toMatchObject({ nodes: [{ name: 'zeta' }], truncated: false })
  })

  it('filters node RPCs and workspace rows before document pagination', async () => {
    const rows: readonly WorkspaceSummary[] = [
      {
        node: 'dev',
        name: 'repo',
        path: '/dev/repo',
        status: 'stopped',
        lifecycle: 'open',
        holderCount: 1,
      },
      {
        node: 'other',
        name: 'repo',
        path: '/other/a|b',
        status: 'stopped',
        lifecycle: 'open',
        holderCount: 1,
      },
      {
        node: 'other',
        name: 'secret',
        path: '/other/secret',
        status: 'stopped',
        lifecycle: 'open',
        holderCount: 1,
      },
    ]
    const list = vi.fn(async (_node?: string, _permitNode?: (node: string) => boolean) => rows)
    const bindings: BindingPort = {
      nodesFor: () => [],
      locate: () => ({ kind: 'unknown' }),
      root: () => '',
      list,
      bind: vi.fn(),
      unbind: vi.fn(),
    }
    const filter = workspaceFilter(
      context({
        permissions: {
          deny: [
            { kind: 'node', node: 'dev' },
            { kind: 'workspace', workspace: 'secret' },
          ],
        },
      }),
    )
    const source = workspaceSource({ request: vi.fn() }, bindings)

    const produced = await source.list(undefined, ['3'], filter)
    const permitNode = list.mock.calls[0]?.[1]

    expect(permitNode?.('dev')).toBe(false)
    expect(permitNode?.('other')).toBe(true)
    expect(produced.value).toMatchObject({
      workspaces: [{ target: 'ws:repo', node: 'other', name: 'repo' }],
      total: 1,
      total_lines: 3,
      truncated: false,
    })
    expect(produced.text).toContain('- ws:repo (node: other; ')
    expect(produced.text).toContain('root: "/other/a|b"')
    expect(produced.text).not.toContain('secret')
    expect(produced.text).not.toContain('node:other')
  })

  it('lists workspace-only grants as ws targets without suggesting their node', async () => {
    const rows: readonly WorkspaceSummary[] = [
      {
        node: 'alpha',
        name: 'only',
        path: '/alpha/only',
        status: 'running',
        lifecycle: 'open',
        holderCount: 1,
      },
      {
        node: 'beta',
        name: 'hidden',
        path: '/beta/hidden',
        status: 'running',
        lifecycle: 'open',
        holderCount: 1,
      },
    ]
    const bindings: BindingPort = {
      nodesFor: () => [],
      locate: () => ({ kind: 'unknown' }),
      root: () => '',
      list: vi.fn(async () => rows),
      bind: vi.fn(),
      unbind: vi.fn(),
    }
    const filter = workspaceFilter(
      context({ permissions: { allow: [{ kind: 'workspace', workspace: 'only' }] } }),
    )
    const source = workspaceSource({ request: vi.fn() }, bindings)

    const produced = await source.list(undefined, undefined, filter)

    expect(produced.value).toMatchObject({
      workspaces: [{ target: 'ws:only', node: 'alpha', name: 'only' }],
      total: 1,
    })
    expect(produced.text).toContain('- ws:only (node: alpha; ')
    expect(produced.text).not.toContain('node:alpha')
    expect(produced.text).not.toContain('next:')
  })
})
