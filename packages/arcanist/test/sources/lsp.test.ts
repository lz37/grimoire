import { describe, expect, it, vi } from 'vitest'

import { lspSource } from '#arcanist/sources/lsp'

import type { RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

interface Call {
  readonly node: string
  readonly method: string
  readonly params: unknown
  readonly options: unknown
}

function makeRpc(handler: (method: string, params: unknown) => unknown) {
  const calls: Call[] = []
  const request = vi.fn(async (node: string, method: string, params: unknown, options: unknown) => {
    calls.push({ node, method, params, options })
    return handler(method, params)
  })
  return { port: { request: request as unknown as RpcPort['request'] }, request, calls }
}

/** The `apply` flag a recorded params object carries, without trusting its shape. */
function applyOf(params: unknown): boolean | undefined {
  if (typeof params !== 'object' || params === null || !('apply' in params)) return undefined
  const value: unknown = params.apply
  return typeof value === 'boolean' ? value : undefined
}

describe('lsp source', () => {
  it('pages servers and carries the caller deadline to workspace.status', async () => {
    const servers = Array.from({ length: 301 }, (_, index) => ({
      server: `s${index + 1}`,
      status: 'running',
    }))
    const { port, calls } = makeRpc(() => ({ lsp: servers }))
    const source = lspSource(port)

    const page = await source.list(scope, undefined, 30_000)

    expect(page.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })
    expect(page.text).toContain('next: lsp { action: "list", selector: ["301-301"] }')
    expect(calls[0]).toEqual({
      node: 'dev',
      method: 'workspace.status',
      params: { name: 'proj' },
      options: { deadlineMs: 30_000 },
    })
  })

  it('spells continuations for the calling surface, including grouped logical pages', async () => {
    const servers = Array.from({ length: 301 }, (_, index) => ({ server: `s${index}` }))
    const references = {
      servers: [
        {
          server: 'ra',
          locations: [{ path: '/srv/a.ts', line: 3, column: 1 }],
          next_selector: ['2-2'],
        },
      ],
    }
    const diagnostics = {
      servers: [],
      page: { text: '== ra\n3:5 error: bad', next_selector: ['folded:3-'] },
    }
    const { port } = makeRpc((method) => {
      if (method === 'workspace.status') return { lsp: servers }
      if (method === 'lsp.references') return references
      return diagnostics
    })
    const source = lspSource(port)

    const list = await source.list(scope, undefined, 30_000, 'flat')
    expect(list.text).toContain('next: lsp_ls { selector: ["301-301"] }')

    const locations = await source.query(
      scope,
      'references',
      { path: 'src/a.ts', line: 3, column: 1, deadlineMs: 30_000 },
      'flat',
    )
    expect(locations.text).toContain('next: lsp_references { server: "ra", selector: ["2-2"] }')

    const grouped = await source.query(scope, 'diagnostics', {
      path: 'src/a.ts',
      selectorProfile: 'logical',
    })
    expect(grouped.text).toBe(
      '== ra\n3:5 error: bad\nnext: lsp { action: "diagnostics", selector: ["folded:3-"], selector_profile: "logical" }',
    )
  })

  it('refuses a listing without a workspace before any request', async () => {
    const { port, request } = makeRpc(() => ({ lsp: [] }))
    const source = lspSource(port)

    await expect(source.list({ node: 'dev' })).rejects.toMatchObject({ code: 'target_required' })
    await expect(
      source.query({ node: 'dev' }, 'status', { deadlineMs: 30_000 }),
    ).rejects.toMatchObject({ code: 'target_required' })
    expect(request).not.toHaveBeenCalled()
  })

  it('projects native lifecycle and capability answers without renaming fields', async () => {
    const status = {
      workspace: 'proj',
      servers: [
        {
          server: 'ra',
          status: 'running',
          initialized: true,
          indexing: [
            { token: 't1', kind: 'report', title: 'index', message: 'crates', percentage: 42 },
          ],
        },
        { server: 'ts', status: 'stopped', initialized: false, indexing: [] },
      ],
    }
    const capabilities = {
      workspace: 'proj',
      servers: [{ server: 'ra', initialized: true, capabilities: { hoverProvider: true } }],
    }
    const reload = {
      workspace: 'proj',
      servers: [
        { server: 'ra', status: 'running' },
        { server: 'ts', status: 'stopped', error: { code: 'lsp_unavailable', message: 'boom' } },
      ],
    }
    const { port, calls } = makeRpc((method) => {
      if (method === 'lsp.status') return status
      if (method === 'lsp.capabilities') return capabilities
      return reload
    })
    const source = lspSource(port)

    const statusOutcome = await source.query(scope, 'status', { deadlineMs: 12_000 })
    expect(statusOutcome.value).toEqual(status)
    expect(statusOutcome.text).toBe(
      'ra (running) initialized indexing: report index: crates 42%\nts (stopped) not initialized',
    )

    const capabilitiesOutcome = await source.query(scope, 'capabilities', {
      path: 'src/a.ts',
      deadlineMs: 30_000,
    })
    expect(capabilitiesOutcome.value).toEqual(capabilities)
    expect(capabilitiesOutcome.text).toBe('ra (initialized): {"hoverProvider":true}')

    const reloadOutcome = await source.query(scope, 'reload', {
      server: 'ra',
      deadlineMs: 5_000,
    })
    expect(reloadOutcome.value).toEqual(reload)
    expect(reloadOutcome.text).toBe('ra (running)\nts (stopped): boom')

    expect(calls).toEqual([
      {
        node: 'dev',
        method: 'lsp.status',
        params: { workspace: 'proj' },
        options: { deadlineMs: 12_000 },
      },
      {
        node: 'dev',
        method: 'lsp.capabilities',
        params: { workspace: 'proj', path: 'src/a.ts' },
        options: { deadlineMs: 30_000 },
      },
      {
        node: 'dev',
        method: 'lsp.reload',
        params: { workspace: 'proj', server: 'ra' },
        options: { deadlineMs: 5_000 },
      },
    ])
  })

  it('lists document or workspace symbols and keeps node paging', async () => {
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [
        {
          server: 'ra',
          symbols: [
            { name: 'run', kind: 12, container: 'Runner', path: '/srv/a.ts', line: 3, column: 1 },
          ],
          total: 2,
          truncated: true,
          next_selector: ['2-2'],
        },
      ],
    }
    const { port, calls } = makeRpc(() => result)
    const source = lspSource(port)

    const document = await source.query(scope, 'symbols', {
      path: 'src/a.ts',
      server: 'ra',
      selector: ['1-1'],
      deadlineMs: 30_000,
    })
    expect(document.value).toEqual(result)
    expect(document.text).toBe(
      'ra: run [12] /srv/a.ts:3:1 in Runner\nnext: lsp_symbols { server: "ra", selector: ["2-2"] }',
    )

    const workspace = await source.query(scope, 'symbols', {
      path: '*',
      query: 'Order',
      deadlineMs: 30_000,
    })
    expect(workspace.text).toContain('ra: run [12] /srv/a.ts:3:1 in Runner')

    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      server: 'ra',
      selector: ['1-1'],
    })
    expect(calls[1]?.params).toEqual({ workspace: 'proj', path: '*', query: 'Order' })
  })

  it('lists and applies code actions without reading a preview as applied', async () => {
    const listing = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [
        {
          server: 'ra',
          actions: [
            { title: 'Organize imports', kind: 'source.organizeImports', has_edit: true },
            { title: 'Explain', disabled: 'no source' },
          ],
          total: 2,
          truncated: false,
        },
      ],
    }
    const appliedListing = {
      ...listing,
      applied: {
        server: 'ra',
        title: 'Organize imports',
        applied: false,
        edits: [],
        operations: [],
        error: { code: 'upstream_error', message: 'declined' },
      },
    }
    const { port, calls } = makeRpc((_method, params) =>
      applyOf(params) === true ? appliedListing : listing,
    )
    const source = lspSource(port)

    const preview = await source.query(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 1,
      column: 1,
      query: 'Organize',
      apply: true,
      selector: ['1-2'],
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })
    expect(preview.value).toEqual(appliedListing)
    expect(preview.text).toContain('ra: Organize imports [source.organizeImports] (edit)')
    expect(preview.text).toContain('ra "Organize imports": not applied — declined edits: none')

    const plain = await source.query(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 1,
      symbol: 'import',
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })
    expect(plain.text).toContain('Explain (disabled: no source)')
    expect(plain.text).not.toContain('applied')

    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 1,
      column: 1,
      query: 'Organize',
      apply: true,
      selector: ['1-2'],
      selector_profile: 'logical',
    })
    expect(calls[1]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 1,
      symbol: 'import',
      selector_profile: 'logical',
    })
  })

  it('keeps a rename preview distinct from an applied rename', async () => {
    const preview = {
      workspace: 'proj',
      path: 'src/a.ts',
      new_name: 'b',
      apply: false,
      edits: [
        {
          path: '/srv/a.ts',
          edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, new_text: 'b' }],
        },
      ],
      operations: [{ kind: 'rename', path: '/srv/a.ts', to: '/srv/b.ts', ignore: false }],
      applied: false,
    }
    const applied = { ...preview, apply: true, applied: true }
    const { port } = makeRpc((_method, params) => (applyOf(params) === true ? applied : preview))
    const source = lspSource(port)

    const before = await source.query(scope, 'rename', {
      path: 'src/a.ts',
      line: 1,
      symbol: 'a',
      newName: 'b',
      apply: false,
      deadlineMs: 30_000,
    })
    expect(before.text).toContain('rename src/a.ts -> b: preview (not applied)')
    expect(before.text).toContain(
      'edits: /srv/a.ts (1 edits); operations: rename /srv/a.ts -> /srv/b.ts',
    )

    const after = await source.query(scope, 'rename', {
      path: 'src/a.ts',
      line: 1,
      column: 3,
      newName: 'b',
      apply: true,
      deadlineMs: 30_000,
    })
    expect(after.text).toContain('rename src/a.ts -> b: applied')
    expect(after.value).toEqual(applied)
  })

  it('reports a moved file and a previewed move faithfully', async () => {
    const preview = {
      workspace: 'proj',
      from: 'src/a.ts',
      to: 'src/b.ts',
      apply: false,
      edits: [],
      operations: [{ kind: 'rename', path: '/srv/a.ts', to: '/srv/b.ts', ignore: false }],
      moved: false,
    }
    const moved = { ...preview, apply: true, moved: true }
    const { port } = makeRpc((_method, params) => (applyOf(params) === true ? moved : preview))
    const source = lspSource(port)

    const before = await source.query(scope, 'rename_file', {
      path: 'src/a.ts',
      newName: 'src/b.ts',
      apply: false,
      deadlineMs: 30_000,
    })
    expect(before.text).toContain('move src/a.ts -> src/b.ts: preview (not moved)')
    expect(before.text).toContain('operations: rename /srv/a.ts -> /srv/b.ts')

    const after = await source.query(scope, 'rename_file', {
      path: 'src/a.ts',
      newName: 'src/b.ts',
      apply: true,
      deadlineMs: 30_000,
    })
    expect(after.text).toContain('move src/a.ts -> src/b.ts: moved')
    expect(after.value).toEqual(moved)
  })

  it('passes a raw payload or auto-build fields and renders the raw result', async () => {
    const raw = {
      workspace: 'proj',
      server: 'ra',
      method: 'textDocument/hover',
      result: { contents: 'string' },
    }
    const { port, calls } = makeRpc(() => raw)
    const source = lspSource(port)

    const explicit = await source.query(scope, 'request', {
      method: 'textDocument/hover',
      payload: { textDocument: { uri: 'file:///a.ts' } },
      deadlineMs: 30_000,
    })
    expect(explicit.value).toEqual(raw)
    expect(explicit.text).toBe('{\n  "contents": "string"\n}')

    await source.query(scope, 'request', {
      method: 'workspace/symbol',
      path: '*',
      line: 1,
      symbol: 'Order',
      deadlineMs: 30_000,
    })

    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      method: 'textDocument/hover',
      payload: { textDocument: { uri: 'file:///a.ts' } },
    })
    expect(calls[1]?.params).toEqual({
      workspace: 'proj',
      method: 'workspace/symbol',
      path: '*',
      line: 1,
      symbol: 'Order',
    })
  })

  it('sends a symbol instead of a column and keeps the node continuation', async () => {
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [
        {
          server: 'ra',
          locations: [{ path: '/srv/a.ts', line: 3, column: 1 }],
          total: 2,
          truncated: true,
          next_selector: ['2-2'],
        },
      ],
    }
    const { port, calls } = makeRpc(() => result)
    const source = lspSource(port)

    const outcome = await source.query(scope, 'definition', {
      path: 'src/a.ts',
      line: 10,
      symbol: 'run#2',
      selector: ['1-1'],
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })

    expect(outcome.value).toEqual(result)
    expect(outcome.text).toBe(
      'ra: /srv/a.ts:3:1\nnext: lsp { action: "definition", server: "ra", selector: ["2-2"] }',
    )
    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 10,
      symbol: 'run#2',
      selector: ['1-1'],
      selector_profile: 'logical',
    })
    expect(calls[0]?.params).not.toHaveProperty('column')
  })

  it('renders a per-server failure without losing the other answers', async () => {
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [
        {
          server: 'ra',
          locations: [],
          total: 0,
          truncated: false,
          error: { code: 'lsp_unavailable', message: 'gone' },
        },
        { server: 'ts', locations: [], total: 0, truncated: false },
      ],
    }
    const { port } = makeRpc(() => result)
    const source = lspSource(port)

    const outcome = await source.query(scope, 'implementation', {
      path: 'src/a.ts',
      line: 1,
      column: 1,
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })

    expect(outcome.text).toBe('ra: gone\nts: (none)')
  })

  it('sends every remaining query family with its own method and fields', async () => {
    const diag = {
      workspace: 'proj',
      path: '/srv/a.ts',
      version: 1,
      servers: [
        {
          server: 'ra',
          diagnostics: [{ message: 'bad', range: { start: { line: 2 } } }],
          total: 1,
          truncated: false,
        },
        {
          server: 'ts',
          diagnostics: [],
          total: 0,
          truncated: false,
          error: { code: 'timeout', message: 'slow' },
        },
      ],
    }
    const locations = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [
        {
          server: 'ra',
          locations: [{ path: '/srv/a.ts', line: 3, column: 1 }],
          total: 1,
          truncated: false,
        },
      ],
    }
    const hover = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [{ server: 'ra', contents: 'docs' }],
      total: 1,
      truncated: false,
    }
    const { port, calls } = makeRpc((method) => {
      if (method === 'lsp.diagnostics') return diag
      if (method === 'lsp.hover') return hover
      return locations
    })
    const source = lspSource(port)

    const diagnostics = await source.query(scope, 'diagnostics', {
      path: 'src/a.ts',
      selector: ['folded:1-10'],
      selectorProfile: 'logical',
      deadlineMs: 20_000,
    })
    expect(diagnostics.text).toBe('ra: 3: bad\nts: slow')

    const references = await source.query(scope, 'references', {
      path: 'src/a.ts',
      line: 3,
      column: 1,
      server: 'ra',
      includeDeclaration: false,
      selector: ['1-50'],
      deadlineMs: 30_000,
    })
    expect(references.text).toBe('ra: /srv/a.ts:3:1')

    const typeDefinition = await source.query(scope, 'type_definition', {
      path: 'src/a.ts',
      line: 3,
      column: 1,
      server: 'ra',
      selector: ['1-2'],
      deadlineMs: 30_000,
    })
    expect(typeDefinition.text).toBe('ra: /srv/a.ts:3:1')

    const hovered = await source.query(scope, 'hover', {
      path: 'src/a.ts',
      line: 3,
      column: 1,
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })
    expect(hovered.text).toBe(JSON.stringify(hover, null, 2))

    expect(calls.map((call) => call.method)).toEqual([
      'lsp.diagnostics',
      'lsp.references',
      'lsp.type_definition',
      'lsp.hover',
    ])
    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      selector: ['folded:1-10'],
      selector_profile: 'logical',
    })
    expect(calls[1]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 3,
      column: 1,
      server: 'ra',
      include_declaration: false,
      selector: ['1-50'],
    })
    expect(calls[2]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 3,
      column: 1,
      server: 'ra',
      selector: ['1-2'],
    })
    expect(calls[3]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 3,
      column: 1,
      selector_profile: 'logical',
    })
  })

  it('projects the native logical page and its continuation instead of server rows', async () => {
    const page = (text: string, next?: string[]) => ({
      text,
      first_line: 1,
      last_line: 2,
      total_lines: 10,
      truncated: next !== undefined,
      ...(next === undefined ? {} : { next_selector: next }),
    })
    const diagnostics = {
      workspace: 'proj',
      path: '/srv/a.ts',
      version: 7,
      servers: [],
      page: page('== ra\n3:5 error TS1: bad', ['folded:3-']),
    }
    const definition = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [],
      page: page('== ra\n/srv/a.ts:3:1', ['folded:2001-']),
    }
    const implementation = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [],
      page: page('== ts\n/srv/a.ts:9:2'),
    }
    const hover = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [],
      total: 0,
      truncated: false,
      page: page('== ra\n**docs**'),
    }
    const { port, calls } = makeRpc((method) => {
      if (method === 'lsp.diagnostics') return diagnostics
      if (method === 'lsp.definition') return definition
      if (method === 'lsp.implementation') return implementation
      return hover
    })
    const source = lspSource(port)

    const diagnosticsOutcome = await source.query(
      scope,
      'diagnostics',
      {
        path: 'src/a.ts',
        selector: ['folded:1-2'],
        selectorProfile: 'logical',
        deadlineMs: 20_000,
      },
      'flat',
    )
    expect(diagnosticsOutcome.value).toEqual(diagnostics)
    expect(diagnosticsOutcome.text).toBe(
      '== ra\n3:5 error TS1: bad\nnext: lsp_diagnostics { selector: ["folded:3-"] }',
    )

    const definitionOutcome = await source.query(
      scope,
      'definition',
      {
        path: 'src/a.ts',
        line: 3,
        column: 1,
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(definitionOutcome.text).toBe(
      '== ra\n/srv/a.ts:3:1\nnext: lsp_definition { selector: ["folded:2001-"] }',
    )

    const implementationOutcome = await source.query(
      scope,
      'implementation',
      {
        path: 'src/a.ts',
        line: 9,
        column: 2,
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(implementationOutcome.text).toBe('== ts\n/srv/a.ts:9:2')

    const hoverOutcome = await source.query(
      scope,
      'hover',
      {
        path: 'src/a.ts',
        line: 3,
        column: 1,
        selectorProfile: 'logical',
        deadlineMs: 30_000,
      },
      'flat',
    )
    expect(hoverOutcome.text).toBe('== ra\n**docs**')

    expect(calls.map((call) => call.params)).toEqual([
      {
        workspace: 'proj',
        path: 'src/a.ts',
        selector: ['folded:1-2'],
        selector_profile: 'logical',
      },
      {
        workspace: 'proj',
        path: 'src/a.ts',
        line: 3,
        column: 1,
        selector_profile: 'logical',
      },
      {
        workspace: 'proj',
        path: 'src/a.ts',
        line: 9,
        column: 2,
        selector_profile: 'logical',
      },
      {
        workspace: 'proj',
        path: 'src/a.ts',
        line: 3,
        column: 1,
        selector_profile: 'logical',
      },
    ])
  })

  it('keeps an apply outcome beside a logical code action page', async () => {
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      servers: [],
      page: {
        text: '== ra\n1. Organize imports [source.organizeImports] edit',
        first_line: 1,
        last_line: 1,
        total_lines: 1,
        truncated: true,
        next_selector: ['folded:2-'],
      },
      applied: {
        server: 'ra',
        title: 'Organize imports',
        applied: true,
        edits: [{ path: '/srv/a.ts', edits: [{}] }],
        operations: [],
      },
    }
    const { port } = makeRpc(() => result)
    const source = lspSource(port)

    const outcome = await source.query(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 1,
      column: 1,
      query: 'Organize',
      apply: true,
      selectorProfile: 'logical',
      deadlineMs: 30_000,
    })

    expect(outcome.value).toEqual(result)
    expect(outcome.text).toBe(
      '== ra\n1. Organize imports [source.organizeImports] edit\nnext: lsp_code_actions { selector: ["folded:2-"] }\nra "Organize imports": applied edits: /srv/a.ts (1 edits)',
    )
  })

  it('propagates a native reload timeout instead of rendering a completed reload', async () => {
    const timeout = Object.assign(new Error('reload in progress'), {
      code: 'timeout',
      data: { reason: 'lsp_reload_in_progress' },
    })
    const { port } = makeRpc(() => {
      throw timeout
    })
    const source = lspSource(port)

    await expect(
      source.query(scope, 'reload', { server: 'ra', deadlineMs: 5_000 }),
    ).rejects.toMatchObject({ code: 'timeout', data: { reason: 'lsp_reload_in_progress' } })
  })
})
