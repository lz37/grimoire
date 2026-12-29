import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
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
import { validateArguments } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

const produced: Produced = { value: { page: { text: '' } }, text: '' }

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

    const result = await lspList({ target: 'ws:other', timeout_ms: 30000, selector: ['1-5'] }, ctx)

    expect(result).toBe(produced)
    expect(list).toHaveBeenCalledWith(scope, ['1-5'], 30_000)
  })

  it('refuses a selector the action declares no grammar for', async () => {
    const { ctx, list } = recording()

    await expect(lspList({ selector: ['nonsense'], timeout_ms: 30000 }, ctx)).rejects.toMatchObject(
      {
        code: 'bad_frame',
      },
    )
    expect(list).not.toHaveBeenCalled()
  })

  it('pages lifecycle status with the call deadline', async () => {
    const { ctx, query } = recording()

    const result = await lspStatus({ timeout_ms: 12000, selector: ['folded:11-20'] }, ctx)

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'status', {
      deadlineMs: 12_000,
      selector: ['folded:11-20'],
    })
  })

  it('keeps the capability selector and its optional path together', async () => {
    const { ctx, query } = recording()

    await lspCapabilities({ timeout_ms: 30000, path: 'src/a.ts', selector: ['3-4', 'raw'] }, ctx)
    await lspCapabilities({ timeout_ms: 30000 }, ctx)

    expect(query).toHaveBeenNthCalledWith(1, scope, 'capabilities', {
      path: 'src/a.ts',
      selector: ['3-4', 'raw'],
      deadlineMs: 30_000,
    })
    expect(query).toHaveBeenNthCalledWith(2, scope, 'capabilities', { deadlineMs: 30_000 })
  })

  it('rejects incompatible selector units before querying live status', async () => {
    const { ctx, query } = recording()

    await expect(
      lspStatus({ timeout_ms: 12000, selector: ['raw', 'folded:1'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { action: 'lsp.status', kind: 'raw_folded' },
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('queries diagnostics with only the path and selector it was given', async () => {
    const { ctx, query } = recording()

    const result = await lspDiagnostics(
      { path: 'src/a.ts', timeout_ms: 20000, selector: ['1-10'] },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'diagnostics', {
      path: 'src/a.ts',
      selector: ['1-10'],
      deadlineMs: 20_000,
    })
  })

  it('accepts folded and raw selectors before querying the server', async () => {
    const { ctx, query } = recording()

    await lspDefinition(
      { path: 'src/a.ts', line: 1, column: 1, selector: ['folded:1-20'], timeout_ms: 30000 },
      ctx,
    )
    await lspDefinition(
      { path: 'src/a.ts', line: 1, column: 1, selector: ['raw'], timeout_ms: 30000 },
      ctx,
    )

    expect(query).toHaveBeenCalledTimes(2)
  })

  it('sends a definition by column when the call counted one', async () => {
    const { ctx, query } = recording()

    const result = await lspDefinition(
      { path: 'src/a.ts', line: 10, column: 5, timeout_ms: 30000, selector: ['1-3'] },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'definition', {
      path: 'src/a.ts',
      line: 10,
      column: 5,
      selector: ['1-3'],
      deadlineMs: 30_000,
    })
  })

  it('passes a symbol form to the node instead of inventing a column', async () => {
    const { ctx, query } = recording()

    await lspDefinition({ path: 'src/a.ts', line: 10, symbol: 'run#2', timeout_ms: 30000 }, ctx)
    await lspImplementation(
      { path: 'src/a.ts', line: 4, symbol: 'impl', timeout_ms: 30000, selector: ['folded:1-5'] },
      ctx,
    )
    await lspTypeDefinition(
      { path: 'src/a.ts', line: 6, column: 2, server: 'ra', timeout_ms: 30000, selector: ['1-2'] },
      ctx,
    )

    expect(query).toHaveBeenNthCalledWith(1, scope, 'definition', {
      path: 'src/a.ts',
      line: 10,
      symbol: 'run#2',
      deadlineMs: 30_000,
    })
    expect(query).toHaveBeenNthCalledWith(2, scope, 'implementation', {
      path: 'src/a.ts',
      line: 4,
      symbol: 'impl',
      selector: ['folded:1-5'],
      deadlineMs: 30_000,
    })
    expect(query).toHaveBeenNthCalledWith(3, scope, 'type_definition', {
      path: 'src/a.ts',
      line: 6,
      column: 2,
      server: 'ra',
      selector: ['1-2'],
      deadlineMs: 30_000,
    })
  })

  it('refuses a position with neither column nor symbol before the source runs', async () => {
    const { ctx, query } = recording()

    await expect(
      lspDefinition({ path: 'src/a.ts', line: 10, timeout_ms: 30000 }, ctx),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      message: 'definition needs line and column or symbol',
    })
    await expect(
      lspCodeActions({ path: 'src/a.ts', line: 10, timeout_ms: 30000 }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      lspRename({ path: 'src/a.ts', line: 10, new_name: 'x', timeout_ms: 30000 }, ctx),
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
        timeout_ms: 30000,
      },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'references', {
      server: 'tsserver',
      path: 'src/a.ts',
      line: 3,
      column: 7,
      includeDeclaration: false,
      selector: ['1-50'],
      deadlineMs: 30_000,
    })
  })

  it('leaves include_declaration to the node default when absent', async () => {
    const { ctx, query } = recording()

    await lspReferences({ path: 'src/a.ts', line: 3, column: 7, timeout_ms: 30000 }, ctx)

    expect(query).toHaveBeenCalledWith(scope, 'references', {
      path: 'src/a.ts',
      line: 3,
      column: 7,
      deadlineMs: 30_000,
    })
  })

  it('queries hover with the position and no invented server', async () => {
    const { ctx, query } = recording()

    const result = await lspHover(
      {
        path: 'src/a.ts',
        line: 4,
        column: 2,
        timeout_ms: 30000,
        server: 'ignored',
        selector: ['folded:1-3'],
      },
      ctx,
    )

    expect(result).toBe(produced)
    expect(query).toHaveBeenCalledWith(scope, 'hover', {
      path: 'src/a.ts',
      line: 4,
      column: 2,
      selector: ['folded:1-3'],
      deadlineMs: 30_000,
    })
  })

  it('lists symbols for one document or searches the workspace with path *', async () => {
    const { ctx, query } = recording()

    await lspSymbols({ path: 'src/a.ts', server: 'ra', timeout_ms: 30000, selector: ['1-20'] }, ctx)
    await lspSymbols({ path: '*', query: 'Order', timeout_ms: 30000 }, ctx)

    expect(query).toHaveBeenNthCalledWith(1, scope, 'symbols', {
      path: 'src/a.ts',
      server: 'ra',
      selector: ['1-20'],
      deadlineMs: 30_000,
    })
    expect(query).toHaveBeenNthCalledWith(2, scope, 'symbols', {
      path: '*',
      query: 'Order',
      deadlineMs: 30_000,
    })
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
        timeout_ms: 30000,
      },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 3,
      symbol: 'import',
      query: 'Organize',
      apply: true,
      selector: ['folded:1-4'],
      deadlineMs: 30_000,
    })
  })

  it('carries the program byte budget when a program lists code actions', async () => {
    const query = vi.fn(async () => produced)
    const ctx = context({
      lsp: { list: vi.fn(), query },
      program: { maxBytes: 4_096 },
    })

    await lspCodeActions({ path: 'src/a.ts', line: 3, symbol: 'import', timeout_ms: 30000 }, ctx)

    expect(query).toHaveBeenCalledWith(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 3,
      symbol: 'import',
      programBytes: 4_096,
      deadlineMs: 30_000,
    })
  })

  it('renames by symbol and keeps an omitted apply for the node default', async () => {
    const { ctx, query } = recording()

    await lspRename(
      { path: 'src/a.ts', line: 3, symbol: 'old#1', new_name: 'new', timeout_ms: 30000 },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(scope, 'rename', {
      path: 'src/a.ts',
      line: 3,
      symbol: 'old#1',
      newName: 'new',
      deadlineMs: 30_000,
    })
  })

  it('moves a file with its explicit preview flag', async () => {
    const { ctx, query } = recording()

    await lspRenameFile(
      { path: 'src/a.ts', new_name: 'src/b.ts', apply: false, timeout_ms: 30000 },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(scope, 'rename_file', {
      path: 'src/a.ts',
      newName: 'src/b.ts',
      apply: false,
      deadlineMs: 30_000,
    })
  })

  it('parses the contract JSON payload before it reaches a node', async () => {
    const { ctx, query } = recording()
    const payload = '{"textDocument":{"uri":"file:///a.ts"},"position":{"line":1,"character":2}}'

    await lspRequest({ query: 'textDocument/hover', payload, timeout_ms: 30000 }, ctx)

    expect(query).toHaveBeenCalledWith(scope, 'request', {
      method: 'textDocument/hover',
      payload: { textDocument: { uri: 'file:///a.ts' }, position: { line: 1, character: 2 } },
      deadlineMs: 30_000,
    })
  })

  it('auto-builds a request from path and position when payload is absent', async () => {
    const { ctx, query } = recording()

    await lspRequest(
      {
        query: 'textDocument/definition',
        path: 'src/a.ts',
        line: 2,
        symbol: 'run',
        timeout_ms: 30000,
      },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(scope, 'request', {
      method: 'textDocument/definition',
      path: 'src/a.ts',
      line: 2,
      symbol: 'run',
      deadlineMs: 30_000,
    })
  })

  it('refuses a payload that is not JSON without sending a request', async () => {
    const { ctx, query } = recording()

    await expect(
      lspRequest({ query: 'textDocument/hover', payload: '{nope', timeout_ms: 30000 }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      message: 'payload must be valid JSON',
      data: { reason: 'invalid_arguments', field: 'payload' },
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('reloads one server or every server with the caller deadline', async () => {
    const { ctx, query } = recording()

    await lspReload({ server: 'ra', timeout_ms: 300000 }, ctx)
    await lspReload({ timeout_ms: 5000 }, ctx)

    expect(query).toHaveBeenNthCalledWith(1, scope, 'reload', {
      server: 'ra',
      deadlineMs: 300_000,
    })
    expect(query).toHaveBeenNthCalledWith(2, scope, 'reload', { deadlineMs: 5_000 })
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

    await expect(lspReload({ server: 'ra', timeout_ms: 5000 }, ctx)).rejects.toMatchObject({
      code: 'timeout',
      data: { reason: 'lsp_reload_in_progress' },
    })
  })

  it('requires a workspace target before any source call', async () => {
    const list = vi.fn(async () => produced)
    const query = vi.fn(async () => produced)
    const nodeContext = context({ lsp: { list, query } }, { kind: 'node', node: 'dev' })

    await expect(lspStatus({ timeout_ms: 30000 }, nodeContext)).rejects.toMatchObject({
      code: 'target_required',
    })
    await expect(lspList({ timeout_ms: 30000 }, nodeContext)).rejects.toMatchObject({
      code: 'target_required',
    })
    expect(list).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('applies each LSP contract default only when timeout is omitted', async () => {
    const { ctx, query } = recording()
    const contract = (name: string) => {
      const entry = CONTRACTS.find((candidate) => candidate.name === name)
      if (entry === undefined) throw new Error(`missing ${name} contract`)
      return entry
    }
    const list = vi.fn(async () => produced)
    const listCtx = context({ lsp: { list, query } })

    const listed = validateArguments(contract('lsp_ls').parameters, {})
    expect(listed.timeout_ms).toBe(30000)
    await lspList(listed, listCtx)
    expect(list).toHaveBeenCalledWith(scope, undefined, 30_000)

    const diagnostics = validateArguments(contract('lsp_diagnostics').parameters, {
      path: 'src/a.ts',
    })
    expect(diagnostics.timeout_ms).toBe(60000)
    await lspDiagnostics(diagnostics, ctx)
    expect(query).toHaveBeenLastCalledWith(scope, 'diagnostics', {
      path: 'src/a.ts',
      deadlineMs: 60_000,
    })

    const reload = validateArguments(contract('lsp_reload').parameters, {})
    expect(reload.timeout_ms).toBe(60000)
    await lspReload(reload, ctx)
    expect(query).toHaveBeenLastCalledWith(scope, 'reload', { deadlineMs: 60_000 })

    const explicit = validateArguments(contract('lsp_stat').parameters, { timeout_ms: 12000 })
    expect(explicit.timeout_ms).toBe(12000)
  })

  it('refuses a timeout outside the Pkl bounds', async () => {
    const { ctx, query } = recording()

    await expect(lspStatus({ timeout_ms: 4000 }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: {
        reason: 'invalid_arguments',
        field: 'timeout_ms',
        minimum: 5000,
        maximum: 300000,
      },
    })
    await expect(lspStatus({ timeout_ms: 301000 }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
    })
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
