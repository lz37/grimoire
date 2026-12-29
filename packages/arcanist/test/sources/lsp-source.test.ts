import { describe, expect, it } from 'vitest'

import { lspSource } from '#arcanist/sources/lsp'

import { listPage, makeRpc, scope } from './protocol-fixtures.js'

describe('lsp source', () => {
  it('uses a seconds budget for workspace LSP hints, never suggesting reload for watch failures', async () => {
    const { port } = makeRpc(() => ({
      workspace: 'proj',
      servers: [],
      page: listPage,
      pending_config: [
        { family: 'lsp', kind: 'modified', server: 'ts' },
        { family: 'lsp', kind: 'watch_failed' },
      ],
    }))
    const status = await lspSource(port).query(scope, 'status', {})
    expect(status.text).toContain(
      'reload {"target":"ws:proj","component":"lsp","server":"ts","timeout_ms":60000}',
    )
    expect(status.text).toContain('watcher unavailable')
    expect(status.text?.match(/To apply: reload/g)).toHaveLength(1)
  })

  it('preserves native diagnostics and navigation pages', async () => {
    const { port, request } = makeRpc((_node, method) => {
      const page = { first_line: 1, last_line: 1, total_lines: 1, truncated: false }
      const identity = { workspace: 'proj', path: 'src/a.ts' }
      if (method === 'workspace.status') {
        return {
          lsp: [{ server: 'pyright', status: 'running' }],
          page: {
            ...page,
            text: '3:| pyright | running |',
            first_line: 3,
            last_line: 3,
            total_lines: 4,
            truncated: true,
            next_selector: ['4-4'],
          },
        }
      }
      if (method === 'lsp.diagnostics') {
        return { ...identity, version: 1, page: { ...page, text: '1:| pyright | 3 | x |' } }
      }
      return { ...identity, page: { ...page, text: '1:| pyright | src/a.ts | 3 | 1 |' } }
    })
    const source = lspSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe(
      '3:| pyright | running |\nnext: lsp_ls { target: "ws:proj", selector: ["4-4"] }',
    )
    expect(request).toHaveBeenLastCalledWith('dev', 'workspace.status', {
      name: 'proj',
      view: 'lsp',
      selector: [],
    })

    const diag = await source.query(scope, 'diagnostics', { path: 'src/a.ts' })
    expect(diag.text).toBe('1:| pyright | 3 | x |')

    const def = await source.query(scope, 'definition', { path: 'src/a.ts', line: 4, column: 2 })
    expect(def.text).toBe('1:| pyright | src/a.ts | 3 | 1 |')

    // The position crosses as the 1-based character pair the schema documents;
    // the node owns the UTF-16 conversion and needs the real line to do it.
    expect(request).toHaveBeenLastCalledWith('dev', 'lsp.definition', {
      workspace: 'proj',
      path: 'src/a.ts',
      line: 4,
      column: 2,
    })
  })
})
