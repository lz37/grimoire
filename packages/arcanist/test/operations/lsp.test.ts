import { describe, expect, it, vi } from 'vitest'

import {
  lspCapabilities,
  lspCodeActions,
  lspDefinition,
  lspDiagnostics,
  lspHover,
  lspImplementation,
  lspList,
  lspOperations,
  lspReferences,
  lspReload,
  lspRename,
  lspRenameFile,
  lspRequest,
  lspStatus,
  lspSymbols,
  lspTypeDefinition,
} from '#arcanist/operations/lsp'
import { FLAT_LSP_CAPABILITIES, READ_CAPABILITIES } from '#arcanist/selection/capabilities'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

const produced: Produced = { value: { servers: [] }, text: '(no language servers)' }

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

/** One binding table that holds `proj` on `dev`, so a ws target resolves by name. */
const bindings = {
  nodesFor: (workspace: string) => (workspace === 'proj' ? ['dev'] : []),
  locate: (workspace: string) =>
    workspace === 'proj'
      ? ({ kind: 'unique', node: 'dev', path: '/roots/dev/proj' } as const)
      : ({ kind: 'unknown' } as const),
  root: (node: string, workspace: string) => `/roots/${node}/${workspace}`,
  list: async () => [],
  bind: async (node: string, path: string) => ({
    node,
    name: 'ws',
    path,
    status: 'stopped',
    lifecycle: 'open',
    holderCount: 1,
  }),
  unbind: async () => {
    throw new Error('unused')
  },
}

function context(
  overrides: Partial<ToolContext> = {},
  target: ResolvedTarget = { kind: 'workspace', node: 'dev', workspace: 'proj' },
): OperationContext {
  return { ...makeContext({ bindings, ...overrides }), target }
}

/** One context whose LSP source records the call it received. */
function recording() {
  const list = vi.fn(async () => produced)
  const query = vi.fn(async () => produced)
  return { ctx: context({ lsp: { list, query } }), list, query }
}

describe('lsp operations', () => {
  it('lists through the resolved workspace target with the required deadline', async () => {
    const { ctx, list } = recording()

    const result = await lspList({ target: 'ws:other', timeout: 30, selector: ['1-5'] }, ctx)

    expect(result).toBe(produced)
    expect(list).toHaveBeenCalledWith(scope, ['1-5'], 30_000, 'flat')
  })

  it('rejects raw on the item selector before touching the source', async () => {
    const { ctx, list } = recording()

    await expect(lspList({ selector: ['raw'], timeout: 30 }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('reports lifecycle status with the call deadline', async () => {
    const { ctx, query } = recording()

    const result = await lspStatus({ timeout: 12 }, ctx)

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'status', { deadlineMs: 12_000 }, 'flat')
  })

  it('narrows capabilities by path only when one was given', async () => {
    const { ctx, query } = recording()

    await lspCapabilities({ timeout: 30, path: 'src/a.ts' }, ctx)
    await lspCapabilities({ timeout: 30 }, ctx)

    expect(query).toHaveBeenNthCalledWith(
      1,
      scope,
      'capabilities',
      {
        path: 'src/a.ts',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(query).toHaveBeenNthCalledWith(2, scope, 'capabilities', { deadlineMs: 30_000 }, 'flat')
  })

  it('queries diagnostics with only the path and selector it was given', async () => {
    const { ctx, query } = recording()

    const result = await lspDiagnostics({ path: 'src/a.ts', timeout: 20, selector: ['1-10'] }, ctx)

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      scope,
      'diagnostics',
      {
        path: 'src/a.ts',
        selector: ['1-10'],
        selectorProfile: 'logical',
        deadlineMs: 20_000,
      },
      'flat',
    )
  })

  it('validates flat selectors against the frozen contract profiles, not the legacy item rows', async () => {
    const { ctx, query } = recording()

    await lspDefinition(
      { path: 'src/a.ts', line: 1, column: 1, selector: ['folded:1-20'], timeout: 30 },
      ctx,
    )
    await lspDefinition(
      { path: 'src/a.ts', line: 1, column: 1, selector: ['raw'], timeout: 30 },
      ctx,
    )

    expect(query).toHaveBeenCalledTimes(2)
    expect(READ_CAPABILITIES['lsp.definition']).toMatchObject({
      unit: 'item',
      raw: false,
      defaultItems: 300,
    })
    expect(FLAT_LSP_CAPABILITIES['lsp.definition']).toMatchObject({
      unit: 'logical',
      raw: true,
      defaultItems: 2000,
    })
    expect(FLAT_LSP_CAPABILITIES['lsp.references']).toMatchObject({
      unit: 'item',
      raw: false,
      defaultItems: 300,
    })
  })

  it('sends a definition by column when the call counted one', async () => {
    const { ctx, query } = recording()

    const result = await lspDefinition(
      { path: 'src/a.ts', line: 10, column: 5, timeout: 30, selector: ['1-3'] },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      scope,
      'definition',
      {
        path: 'src/a.ts',
        line: 10,
        column: 5,
        selector: ['1-3'],
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('passes a symbol form to the node instead of inventing a column', async () => {
    const { ctx, query } = recording()

    await lspDefinition({ path: 'src/a.ts', line: 10, symbol: 'run#2', timeout: 30 }, ctx)
    await lspImplementation(
      { path: 'src/a.ts', line: 4, symbol: 'impl', timeout: 30, selector: ['folded:1-5'] },
      ctx,
    )
    await lspTypeDefinition(
      { path: 'src/a.ts', line: 6, column: 2, server: 'ra', timeout: 30, selector: ['1-2'] },
      ctx,
    )

    expect(query).toHaveBeenNthCalledWith(
      1,
      scope,
      'definition',
      {
        path: 'src/a.ts',
        line: 10,
        symbol: 'run#2',
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(query).toHaveBeenNthCalledWith(
      2,
      scope,
      'implementation',
      {
        path: 'src/a.ts',
        line: 4,
        symbol: 'impl',
        selector: ['folded:1-5'],
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(query).toHaveBeenNthCalledWith(
      3,
      scope,
      'type_definition',
      {
        path: 'src/a.ts',
        line: 6,
        column: 2,
        server: 'ra',
        selector: ['1-2'],
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('refuses a position with neither column nor symbol before the source runs', async () => {
    const { ctx, query } = recording()

    await expect(
      lspDefinition({ path: 'src/a.ts', line: 10, timeout: 30 }, ctx),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      message: 'definition needs line and column or symbol',
    })
    await expect(
      lspCodeActions({ path: 'src/a.ts', line: 10, timeout: 30 }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      lspRename({ path: 'src/a.ts', line: 10, new_name: 'x', timeout: 30 }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(query).not.toHaveBeenCalled()
  })

  it('forwards server and include_declaration on references', async () => {
    const { ctx, query } = recording()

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
      scope,
      'references',
      {
        server: 'tsserver',
        path: 'src/a.ts',
        line: 3,
        column: 7,
        includeDeclaration: false,
        selector: ['1-50'],
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('leaves include_declaration to the node default when absent', async () => {
    const { ctx, query } = recording()

    await lspReferences({ path: 'src/a.ts', line: 3, column: 7, timeout: 30 }, ctx)

    expect(query).toHaveBeenCalledWith(
      scope,
      'references',
      {
        path: 'src/a.ts',
        line: 3,
        column: 7,
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('queries hover with the position and no invented server', async () => {
    const { ctx, query } = recording()

    const result = await lspHover(
      {
        path: 'src/a.ts',
        line: 4,
        column: 2,
        timeout: 30,
        server: 'ignored',
        selector: ['folded:1-3'],
      },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(
      scope,
      'hover',
      {
        path: 'src/a.ts',
        line: 4,
        column: 2,
        selector: ['folded:1-3'],
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('lists symbols for one document or searches the workspace with path *', async () => {
    const { ctx, query } = recording()

    await lspSymbols({ path: 'src/a.ts', server: 'ra', timeout: 30, selector: ['1-20'] }, ctx)
    await lspSymbols({ path: '*', query: 'Order', timeout: 30 }, ctx)

    expect(query).toHaveBeenNthCalledWith(
      1,
      scope,
      'symbols',
      {
        path: 'src/a.ts',
        server: 'ra',
        selector: ['1-20'],
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(query).toHaveBeenNthCalledWith(
      2,
      scope,
      'symbols',
      {
        path: '*',
        query: 'Order',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('lists or applies code actions with the query that selects one', async () => {
    const { ctx, query } = recording()

    await lspCodeActions(
      {
        path: 'src/a.ts',
        line: 3,
        symbol: 'import',
        query: 'Organize',
        apply: true,
        selector: ['folded:1-4'],
        timeout: 30,
      },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(
      scope,
      'code_actions',
      {
        path: 'src/a.ts',
        line: 3,
        symbol: 'import',
        query: 'Organize',
        apply: true,
        selector: ['folded:1-4'],
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('renames by symbol and keeps an omitted apply for the node default', async () => {
    const { ctx, query } = recording()

    await lspRename(
      { path: 'src/a.ts', line: 3, symbol: 'old#1', new_name: 'new', timeout: 30 },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(
      scope,
      'rename',
      {
        path: 'src/a.ts',
        line: 3,
        symbol: 'old#1',
        newName: 'new',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('moves a file with its explicit preview flag', async () => {
    const { ctx, query } = recording()

    await lspRenameFile({ path: 'src/a.ts', new_name: 'src/b.ts', apply: false, timeout: 30 }, ctx)

    expect(query).toHaveBeenCalledWith(
      scope,
      'rename_file',
      {
        path: 'src/a.ts',
        newName: 'src/b.ts',
        apply: false,
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('parses the contract JSON payload before it reaches a node', async () => {
    const { ctx, query } = recording()
    const payload = '{"textDocument":{"uri":"file:///a.ts"},"position":{"line":1,"character":2}}'

    await lspRequest({ query: 'textDocument/hover', payload, timeout: 30 }, ctx)

    expect(query).toHaveBeenCalledWith(
      scope,
      'request',
      {
        method: 'textDocument/hover',
        payload: { textDocument: { uri: 'file:///a.ts' }, position: { line: 1, character: 2 } },
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('auto-builds a request from path and position when payload is absent', async () => {
    const { ctx, query } = recording()

    await lspRequest(
      { query: 'textDocument/definition', path: 'src/a.ts', line: 2, symbol: 'run', timeout: 30 },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(
      scope,
      'request',
      {
        method: 'textDocument/definition',
        path: 'src/a.ts',
        line: 2,
        symbol: 'run',
        deadlineMs: 30_000,
      },
      'flat',
    )
  })

  it('refuses a payload that is not JSON without sending a request', async () => {
    const { ctx, query } = recording()

    await expect(
      lspRequest({ query: 'textDocument/hover', payload: '{nope', timeout: 30 }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      message: 'payload must be valid JSON',
      data: { reason: 'invalid_arguments', field: 'payload' },
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('reloads one server or every server with the caller deadline', async () => {
    const { ctx, query } = recording()

    await lspReload({ server: 'ra', timeout: 30 }, ctx)
    await lspReload({ timeout: 5 }, ctx)

    expect(query).toHaveBeenNthCalledWith(
      1,
      scope,
      'reload',
      {
        server: 'ra',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(query).toHaveBeenNthCalledWith(2, scope, 'reload', { deadlineMs: 5_000 }, 'flat')
  })

  it('propagates a timed-out reload instead of reporting a completed one', async () => {
    const timeout = Object.assign(new Error('reload in progress'), {
      code: 'timeout',
      data: { reason: 'lsp_reload_in_progress' },
    })
    const query = vi.fn(async () => {
      throw timeout
    })
    const ctx = context({ lsp: { list: vi.fn(), query } })

    await expect(lspReload({ server: 'ra', timeout: 5 }, ctx)).rejects.toMatchObject({
      code: 'timeout',
      data: { reason: 'lsp_reload_in_progress' },
    })
  })

  it('requires a workspace target before any source call', async () => {
    const list = vi.fn(async () => produced)
    const query = vi.fn(async () => produced)
    const nodeContext = context({ lsp: { list, query } }, { kind: 'node', node: 'dev' })

    await expect(lspStatus({ timeout: 30 }, nodeContext)).rejects.toMatchObject({
      code: 'target_required',
    })
    await expect(lspList({ timeout: 30 }, nodeContext)).rejects.toMatchObject({
      code: 'target_required',
    })
    expect(list).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('refuses a timeout outside the Pkl bounds', async () => {
    const { ctx, query } = recording()

    await expect(lspStatus({ timeout: 4 }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_arguments', field: 'timeout' },
    })
    await expect(lspStatus({ timeout: 301 }, ctx)).rejects.toMatchObject({ code: 'bad_frame' })
    expect(query).not.toHaveBeenCalled()
  })

  it('registers every flat LSP adapter', () => {
    expect(Object.keys(lspOperations).toSorted()).toEqual([
      'lsp.capabilities',
      'lsp.code_actions',
      'lsp.definition',
      'lsp.diagnostics',
      'lsp.hover',
      'lsp.implementation',
      'lsp.list',
      'lsp.references',
      'lsp.reload',
      'lsp.rename',
      'lsp.rename_file',
      'lsp.request',
      'lsp.status',
      'lsp.symbols',
      'lsp.type_definition',
    ])
  })
})
