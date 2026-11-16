import { describe, expect, it, vi } from 'vitest'

import {
  lspDefinition,
  lspDiagnostics,
  lspHover,
  lspList,
  lspReferences,
} from '#arcanist/operations/lsp'

import { makeContext } from '../support/context.js'

import type { Target } from '#arcanist/domain/target'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

const produced: Produced = { value: { servers: [] }, text: '(no language servers)' }

/** One binding table that holds `proj` on `dev`, so a ws target resolves by name. */
const bindings = {
  nodesFor: (workspace: string) => (workspace === 'proj' ? ['dev'] : []),
  root: (node: string, workspace: string) => `/roots/${node}/${workspace}`,
  list: async () => [],
  bind: async (node: string, path: string) => ({ node, name: 'ws', path, status: 'stopped' }),
  unbind: async () => {},
}

function context(
  overrides: Partial<ToolContext> = {},
  target: Target = { kind: 'workspace', workspace: 'proj' },
): OperationContext {
  return { ...makeContext({ bindings, ...overrides }), target }
}

describe('lsp operations', () => {
  it('lists through the resolved workspace target, ignoring target and timeout args', async () => {
    const list = vi.fn(async () => produced)
    const ctx = context({ lsp: { list, query: vi.fn(async () => produced) } })

    const result = await lspList({ target: 'ws:other', timeout: 30, selector: ['1-5'] }, ctx)

    expect(result).toBe(produced)
    expect(list).toHaveBeenCalledWith({ node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }, [
      '1-5',
    ])
  })

  it('rejects raw on the item selector before touching the source', async () => {
    const list = vi.fn(async () => produced)
    const ctx = context({ lsp: { list, query: vi.fn() } })

    await expect(lspList({ selector: ['raw'] }, ctx)).rejects.toMatchObject({ code: 'bad_frame' })
    expect(list).not.toHaveBeenCalled()
  })

  it('rejects a workspace target that exists on several nodes', async () => {
    const ctx = context({ bindings: { ...bindings, nodesFor: () => ['a', 'b'] } })

    await expect(lspDiagnostics({ path: 'src/a.ts', timeout: 10 }, ctx)).rejects.toMatchObject({
      code: 'ws_ambiguous',
      data: { candidates: ['a', 'b'] },
    })
  })

  it('rejects a workspace target no node holds', async () => {
    const ctx = context({ bindings: { ...bindings, nodesFor: () => [] } })

    await expect(lspDiagnostics({ path: 'src/a.ts', timeout: 10 }, ctx)).rejects.toMatchObject({
      code: 'ws_unknown',
    })
  })

  it('queries diagnostics with only the path and selector it was given', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    const result = await lspDiagnostics({ path: 'src/a.ts', timeout: 20, selector: ['1-10'] }, ctx)

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'diagnostics',
      { path: 'src/a.ts', selector: ['1-10'] },
    )
  })

  it('queries definition with the position the call gave', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    const result = await lspDefinition(
      { path: 'src/a.ts', line: 10, column: 5, timeout: 30, selector: ['1-3'] },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'definition',
      { path: 'src/a.ts', line: 10, column: 5, selector: ['1-3'] },
    )
  })

  it('refuses a definition without a column instead of resolving a symbol', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    await expect(
      lspDefinition({ path: 'src/a.ts', line: 10, timeout: 30 }, ctx),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      message: 'definition needs line and column',
    })
    await expect(
      lspDefinition({ path: 'src/a.ts', line: 10, symbol: 'run', timeout: 30 }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(query).not.toHaveBeenCalled()
  })

  it('forwards server and include_declaration on references', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    const result = await lspReferences(
      {
        server: 'tsserver',
        path: 'src/a.ts',
        line: 3,
        column: 7,
        include_declaration: false,
        selector: ['1-50'],
        timeout: 30,
      },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'references',
      {
        server: 'tsserver',
        path: 'src/a.ts',
        line: 3,
        column: 7,
        includeDeclaration: false,
        selector: ['1-50'],
      },
    )
  })

  it('leaves include_declaration to the source default when absent', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    await lspReferences({ path: 'src/a.ts', line: 3, column: 7, timeout: 30 }, ctx)

    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'references',
      { path: 'src/a.ts', line: 3, column: 7 },
    )
  })

  it('queries hover with the position and no invented server', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({ lsp: { list: vi.fn(), query } })

    const result = await lspHover(
      { path: 'src/a.ts', line: 4, column: 2, timeout: 30, server: 'ignored' },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'hover',
      { path: 'src/a.ts', line: 4, column: 2 },
    )
  })
})
