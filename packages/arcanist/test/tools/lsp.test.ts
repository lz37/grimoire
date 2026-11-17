import { describe, expect, it, vi } from 'vitest'

import { lspTool } from '#arcanist/tools/lsp'

import { makeContext } from '../support/context.js'

describe('lsp tool', () => {
  it('lists without a scope', async () => {
    const list = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({ lsp: { list, query: vi.fn() } })

    await lspTool.execute({}, ctx)

    expect(list).toHaveBeenCalledWith(undefined, undefined)
  })

  it('requires line and column for navigation', async () => {
    const ctx = makeContext({ anchor: { node: 'dev', workspace: 'proj' } })
    await expect(
      lspTool.execute({ action: 'definition', path: 'src/a.ts' }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })

  it('passes a navigation request with fields', async () => {
    const query = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      lsp: { list: vi.fn(), query },
    })

    await lspTool.execute({ action: 'definition', path: 'src/a.ts', line: 10, column: 5 }, ctx)

    expect(query).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'definition',
      {
        server: undefined,
        path: 'src/a.ts',
        line: 10,
        column: 5,
        includeDeclaration: undefined,
        selector: undefined,
        selectorProfile: undefined,
      },
    )
  })

  it('forwards logical raw reads without changing the item default', async () => {
    const query = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      lsp: { list: vi.fn(), query },
    })

    await lspTool.execute(
      {
        action: 'hover',
        path: 'src/a.ts',
        line: 10,
        column: 5,
        selector: ['raw'],
        selector_profile: 'logical',
      },
      ctx,
    )

    expect(query).toHaveBeenCalledWith(expect.anything(), 'hover', {
      server: undefined,
      path: 'src/a.ts',
      line: 10,
      column: 5,
      includeDeclaration: undefined,
      selector: ['raw'],
      selectorProfile: 'logical',
    })
  })

  it('refuses a logical profile on an item-only action before any request', async () => {
    const query = vi.fn()
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      lsp: { list: vi.fn(), query },
    })

    await expect(
      lspTool.execute(
        {
          action: 'references',
          path: 'src/a.ts',
          line: 10,
          column: 5,
          selector_profile: 'logical',
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', field: 'selector_profile' },
    })
    expect(query).not.toHaveBeenCalled()
  })
})
