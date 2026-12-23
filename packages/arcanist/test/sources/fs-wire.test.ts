import { describe, expect, it } from 'vitest'

import { fsSource } from '#arcanist/sources/fs'

import { makeRpc, scope } from './protocol-fixtures.js'

describe('fs source wire shape', () => {
  it('crosses the selector, never a window or a page budget', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      return {
        path: '/roots/dev/proj/src/a.ts',
        text: '100:a\n101:b',
        first_line: 1,
        last_line: 101,
        total_lines: 120,
        truncated: false,
        version: 'v1',
        resolved_as: 'literal',
      }
    })
    const source = fsSource(port)

    const outcome = await source.read(scope, 'src/a.ts', {
      selector: ['100-200'],
      mode: 'text',
    })

    expect(outcome.text).toBe('100:a\n101:b')
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['100-200'],
    })
    // The old window fields and the hidden page budget are gone from the
    // request, not merely unused.
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(Object.keys(params).sort()).toEqual(['path', 'selector', 'workspace'])
  })

  it('omits an unset search root so the node resolves the default', async () => {
    const page = { text: '', first_line: 1, last_line: 0, total_lines: 0, truncated: false }
    const { port, request } = makeRpc((_node, method) =>
      method === 'search.glob'
        ? { path: '/roots/dev/proj', matches: [], total: 0, page }
        : { path: '/roots/dev/proj', rows: { mode: 'content', matches: [] }, total: 0, page },
    )
    const source = fsSource(port)

    await source.glob(scope, undefined, '*.ts')
    expect(request).toHaveBeenLastCalledWith('dev', 'search.glob', {
      pattern: '*.ts',
      workspace: 'proj',
    })

    await source.grep({ node: 'dev' }, undefined, 'x', { mode: 'content' })
    expect(request).toHaveBeenLastCalledWith('dev', 'search.grep', { pattern: 'x' })
  })
})
