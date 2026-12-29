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

/** One page envelope, with its continuation when the document had more lines. */
function page(text: string, next?: readonly string[]) {
  return {
    text,
    first_line: 1,
    last_line: 2,
    total_lines: 10,
    truncated: next !== undefined,
    ...(next === undefined ? {} : { next_selector: [...next] }),
  }
}

describe('lsp source', () => {
  it('pages the node’s lsp table and carries the caller deadline', async () => {
    const result = {
      workspace: 'proj',
      lsp: [
        { server: 'ra', status: 'running' },
        { server: 'ts', status: 'stopped' },
      ],
      page: page('| Server | Status |\n| --- | --- |\n| ra | running |\n| ts | stopped |', ['5-']),
    }
    const { port, calls } = makeRpc(() => result)
    const source = lspSource(port)

    const listed = await source.list(scope, ['folded:1-4'], 30_000)

    expect(listed.value).toEqual(result)
    expect(listed.text).toBe(
      '| Server | Status |\n| --- | --- |\n| ra | running |\n| ts | stopped |\nnext: lsp_ls { target: "ws:proj", timeout_ms: 30000, selector: ["5-"] }',
    )
    // The listing is the node's own rendered view of the servers it manages.
    expect(calls[0]).toEqual({
      node: 'dev',
      method: 'workspace.status',
      params: { name: 'proj', view: 'lsp', selector: ['folded:1-4'] },
      options: { deadlineMs: 30_000 },
    })
  })

  it('asks for the default window when no selector was given', async () => {
    const { port, calls } = makeRpc(() => ({
      workspace: 'proj',
      lsp: [],
      page: page('| Server | Status |\n| --- | --- |'),
    }))
    const source = lspSource(port)

    await source.list(scope, undefined)

    expect(calls[0]?.params).toEqual({ name: 'proj', view: 'lsp', selector: [] })
  })

  it('refuses a listing without a workspace before any request', async () => {
    const { port, request } = makeRpc(() => ({ lsp: [], page: page('') }))
    const source = lspSource(port)

    await expect(source.list({ node: 'dev' })).rejects.toMatchObject({ code: 'target_required' })
    await expect(
      source.query({ node: 'dev' }, 'status', { deadlineMs: 30_000 }),
    ).rejects.toMatchObject({ code: 'target_required' })
    expect(request).not.toHaveBeenCalled()
  })

  it('refuses a listing answer that lost its page', async () => {
    const { port } = makeRpc(() => ({ workspace: 'proj', lsp: [] }))
    const source = lspSource(port)

    await expect(source.list(scope)).rejects.toMatchObject({
      code: 'upstream_error',
      data: { reason: 'invalid_response', field: 'page' },
    })
  })

  it('relays one page for every read action and names its own tool', async () => {
    const ops = [
      ['diagnostics', 'lsp_diagnostics'],
      ['definition', 'lsp_definition'],
      ['implementation', 'lsp_implementation'],
      ['type_definition', 'lsp_type_definition'],
      ['references', 'lsp_references'],
      ['hover', 'lsp_hover'],
      ['symbols', 'lsp_symbols'],
    ] as const
    const { port, calls } = makeRpc(() => ({
      workspace: 'proj',
      path: 'src/a.ts',
      version: 3,
      page: page('## ra\n\n| Path | Line | Column |', ['folded:3-']),
    }))
    const source = lspSource(port)

    for (const [op, tool] of ops) {
      const outcome = await source.query(scope, op, {
        path: 'src/a.ts',
        line: 1,
        column: 1,
        deadlineMs: 30_000,
      })
      const position = op === 'diagnostics' || op === 'symbols' ? '' : ', line: 1, column: 1'
      expect(outcome.text).toBe(
        `## ra\n\n| Path | Line | Column |\nnext: ${tool} { target: "ws:proj", path: "src/a.ts"${position}, timeout_ms: 30000, selector: ["folded:3-"] }`,
      )
      // The page is the answer; the node's facts travel beside it unchanged.
      expect(outcome.value).toMatchObject({ workspace: 'proj', path: 'src/a.ts' })
      expect(calls.at(-1)?.params).not.toHaveProperty('selector_profile')
    }
    expect(calls).toHaveLength(ops.length)
  })

  it('sends document lines and never a second dialect key', async () => {
    const { port, calls } = makeRpc(() => ({
      workspace: 'proj',
      path: 'src/a.ts',
      page: page('## ra'),
    }))
    const source = lspSource(port)

    await source.query(scope, 'diagnostics', {
      path: 'src/a.ts',
      selector: ['folded:1-10'],
      deadlineMs: 20_000,
    })
    await source.query(scope, 'references', {
      path: 'src/a.ts',
      line: 3,
      column: 1,
      server: 'ra',
      includeDeclaration: false,
      selector: ['1-50'],
      deadlineMs: 30_000,
    })

    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      selector: ['folded:1-10'],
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
  })

  it('keeps an apply receipt beside the page', async () => {
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      page: page('## ra\n\n| # | Title |\n| --- | --- |\n| 1 | Organize imports |', ['folded:2-']),
      applied: {
        server: 'ra',
        title: 'Organize imports',
        applied: true,
        edits: [{ path: '/srv/a.ts', edits: [{}] }],
        operations: [],
      },
    }
    const { port, calls } = makeRpc(() => result)
    const source = lspSource(port)

    const outcome = await source.query(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 1,
      column: 1,
      query: 'Organize',
      apply: true,
      selector: ['1-2'],
      deadlineMs: 30_000,
    })

    expect(outcome.value).toEqual(result)
    expect(outcome.text).toBe(
      '## ra\n\n| # | Title |\n| --- | --- |\n| 1 | Organize imports |\nra "Organize imports": applied edits: /srv/a.ts (1 edits)\nnext: lsp_code_actions { target: "ws:proj", path: "src/a.ts", line: 1, column: 1, timeout_ms: 30000, selector: ["folded:2-"] }',
    )
    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 1,
      column: 1,
      query: 'Organize',
      apply: true,
      selector: ['1-2'],
    })
  })

  it('forwards the program budget and keeps structured code-action choices beside the page', async () => {
    const program = {
      status: 'complete' as const,
      value: {
        workspace: 'proj',
        path: 'src/a.ts',
        actions: [{ title: 'Organize imports', kind: 'source', has_edit: true }],
      },
    }
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      page: page('## ra (1 action)\n\n| # | Title |\n| --- | --- |\n| 1 | Organize imports |'),
      program,
    }
    const { port, calls } = makeRpc(() => result)
    const source = lspSource(port)

    const outcome = await source.query(scope, 'code_actions', {
      path: 'src/a.ts',
      line: 1,
      column: 1,
      programBytes: 4_096,
      deadlineMs: 30_000,
    })

    expect(outcome.program).toEqual(program)
    expect(outcome.value).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      page: result.page,
    })
    expect(outcome.text).toContain('| 1 | Organize imports |')
    expect(calls[0]?.params).toEqual({
      workspace: 'proj',
      path: 'src/a.ts',
      line: 1,
      column: 1,
      program_bytes: 4_096,
    })
  })

  it('continues the native status and capability pages without changing their scope', async () => {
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
      page: page('1:## ra (running)\n2:Initialized\n3:Indexing: report index: crates 42%', ['4-6']),
    }
    const capabilities = {
      workspace: 'proj',
      servers: [{ server: 'ra', initialized: true, capabilities: { hoverProvider: true } }],
      page: page('1:## ra (initialized)\n2:```json', ['3-4']),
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

    const statusOutcome = await source.query(scope, 'status', {
      deadlineMs: 12_000,
      selector: ['1-3'],
    })
    expect(statusOutcome.value).toEqual(status)
    expect(statusOutcome.text).toBe(
      `${status.page.text}\nnext: lsp_stat { target: "ws:proj", timeout_ms: 12000, selector: ["4-6"] }`,
    )

    const capabilitiesOutcome = await source.query(scope, 'capabilities', {
      path: 'src/a.ts',
      selector: ['1-2'],
      deadlineMs: 30_000,
    })
    expect(capabilitiesOutcome.value).toEqual(capabilities)
    expect(capabilitiesOutcome.text).toBe(
      `${capabilities.page.text}\nnext: lsp_capabilities { target: "ws:proj", path: "src/a.ts", timeout_ms: 30000, selector: ["3-4"] }`,
    )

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
        params: { workspace: 'proj', selector: ['1-3'] },
        options: { deadlineMs: 12_000 },
      },
      {
        node: 'dev',
        method: 'lsp.capabilities',
        params: { workspace: 'proj', path: 'src/a.ts', selector: ['1-2'] },
        options: { deadlineMs: 30_000 },
      },
      {
        node: 'dev',
        method: 'lsp.reload',
        params: { workspace: 'proj', server: 'ra', timeout_ms: 5_000 },
        options: { deadlineMs: 10_000 },
      },
    ])
  })

  it('splits an LSP reload wait from its bounded transport deadline', async () => {
    const { port, calls } = makeRpc(() => ({ workspace: 'proj', servers: [] }))
    const source = lspSource(port)

    await source.query(scope, 'reload', { server: 'ra', deadlineMs: 5_000 })
    expect(calls.at(-1)).toEqual({
      node: 'dev',
      method: 'lsp.reload',
      params: { workspace: 'proj', server: 'ra', timeout_ms: 5_000 },
      options: { deadlineMs: 10_000 },
    })

    // Ordinary wait budgets keep the fixed round-trip reserve.
    await source.query(scope, 'reload', { deadlineMs: 25 })
    expect(calls.at(-1)).toEqual({
      node: 'dev',
      method: 'lsp.reload',
      params: { workspace: 'proj', timeout_ms: 25 },
      options: { deadlineMs: 5_025 },
    })

    // A budget at the timer's own bound must not add headroom past it.
    await source.query(scope, 'reload', { deadlineMs: 2_147_483_647 })
    expect(calls.at(-1)).toEqual({
      node: 'dev',
      method: 'lsp.reload',
      params: { workspace: 'proj', timeout_ms: 2_147_483_647 },
      options: { deadlineMs: 2_147_483_647 },
    })

    // Without a wait budget the node falls back to its transport deadline.
    await source.query(scope, 'reload', { server: 'ra' })
    expect(calls.at(-1)).toEqual({
      node: 'dev',
      method: 'lsp.reload',
      params: { workspace: 'proj', server: 'ra' },
      options: undefined,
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
      page: page('1:```json\n2:{\n3:  "contents": "string"\n4:}\n5:```'),
    }
    const { port, calls } = makeRpc(() => raw)
    const source = lspSource(port)

    const explicit = await source.query(scope, 'request', {
      method: 'textDocument/hover',
      payload: { textDocument: { uri: 'file:///a.ts' } },
      deadlineMs: 30_000,
    })
    expect(explicit.value).toEqual(raw)
    expect(explicit.text).toBe(raw.page.text)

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

  it('keeps optional page data out of model content and copyable next calls', async () => {
    const locations = [{ path: 'src/selected.ts', line: 7, column: 5 }]
    const result = {
      workspace: 'proj',
      path: 'src/a.ts',
      page: page('heading', ['3-']),
      servers: [{ server: 'ts', locations }],
    }
    const { port, calls } = makeRpc(() => result)
    const answer = await lspSource(port).query(scope, 'references', {
      path: result.path,
      line: 4,
      column: 3,
      facts: true,
      deadlineMs: 5000,
    })
    expect(calls.map(({ params }) => params)).toEqual([
      { workspace: 'proj', path: result.path, line: 4, column: 3, facts: true },
    ])
    expect(answer.value).toBe(result)
    expect(answer.text).toContain('next: lsp_references')
    expect(answer.text).not.toMatch(/selected|facts/u)
  })

  it('shortens only the stored preview, retaining a route to this page and the next', async () => {
    const path = '0123456789abcdef0123456789abcdef'
    const text = '1:start\n' + '2:\u{20000}\u21b3'.repeat(7000) + 'last-on-page'
    const answerPage = page(text, ['folded:2001-4000'])
    const { port, request } = makeRpc(() => ({
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result_id: 'local',
      page: answerPage,
    }))
    const answer = await lspSource(port, () => path).query(scope, 'request', {
      method: 'workspace/describe',
      deadlineMs: 30_000,
    })
    expect(answer.value).toMatchObject({ page: answerPage })
    expect(Buffer.byteLength(answer.text!)).toBeLessThan(50_000)
    expect(answer.text).toContain('1:start')
    expect(answer.text).not.toContain('last-on-page')
    expect(answer.text).toContain('omit selector')
    expect(answer.text).toContain(
      `next: read { target: "result", path: "${path}", selector: ["folded:2001-4000"] }`,
    )
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('hands off a stored request to read, not another LSP request', async () => {
    const logical = '0123456789abcdef0123456789abcdef'
    const reply = {
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result: 'complete text',
      result_id: 'epoch-9',
      result_bytes: 4_096,
      result_lines: 300,
      result_created_s: 1_700_000_000,
      page: page('1:preview', ['folded:2001-4000']),
    }
    const { port, request } = makeRpc(() => reply)
    const register = vi.fn(() => logical)
    const answer = await lspSource(port, register).query(scope, 'request', {
      method: reply.method,
      deadlineMs: 30_000,
    })

    expect(answer.value).toMatchObject({
      workspace: 'proj',
      server: 'ra',
      method: reply.method,
      result: 'complete text',
    })
    expect(answer.value).not.toHaveProperty('result_id')
    expect(answer.execution).toEqual({
      target: 'ws:proj',
      server: 'ra',
      method: reply.method,
      stored: { target: 'result', path: logical, selector: ['folded:2001-4000'] },
    })
    expect(answer.text).toBe(
      `1:preview\nnext: read { target: "result", path: ${JSON.stringify(logical)}, selector: ["folded:2001-4000"] }`,
    )
    expect(register).toHaveBeenCalledWith(scope, 'epoch-9', {
      bytes: 4_096,
      lines: 300,
      closed: true,
      createdMs: 1_700_000_000_000,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('names a sealed result even when its entire preview fits', async () => {
    const logical = 'fedcba9876543210fedcba9876543210'
    const reply = {
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result: 'whole response',
      result_id: 'epoch-9',
      page: page('1:whole response'),
    }
    const register = vi.fn(() => logical)
    const answer = await lspSource(makeRpc(() => reply).port, register).query(scope, 'request', {
      method: reply.method,
      deadlineMs: 30_000,
    })

    expect(answer.execution).toEqual({
      target: 'ws:proj',
      server: 'ra',
      method: reply.method,
      stored: { target: 'result', path: logical, selector: [] },
    })
    expect(answer.text).toBe(
      `1:whole response\nstored: read { target: "result", path: ${JSON.stringify(logical)}, selector: [] }`,
    )
    expect(register).toHaveBeenCalledWith(scope, 'epoch-9', {
      bytes: 0,
      lines: 10,
      closed: true,
      createdMs: undefined,
    })
  })

  it('reports registration failure without publishing a dead link', async () => {
    const reply = {
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result: 'complete text',
      result_id: 'epoch-fail',
      page: page('1:preview', ['folded:2001-4000']),
    }
    const { port } = makeRpc(() => reply)
    const register = vi.fn(() => undefined)
    const answer = await lspSource(port, register).query(scope, 'request', {
      method: reply.method,
      deadlineMs: 30_000,
    })

    expect(answer.execution).toEqual({
      target: 'ws:proj',
      server: 'ra',
      method: reply.method,
      storageError: 'result_unavailable',
    })
    expect(answer.execution).not.toHaveProperty('stored')
    expect(answer.value).not.toHaveProperty('result_id')
    expect(answer.text).toBe(
      '1:preview\nexecution accepted; result registration unavailable. Do not repeat the operation.',
    )
    expect(answer.text).not.toContain('epoch-fail')
    expect(answer.text).not.toContain('read { target: "result"')
    expect(register).toHaveBeenCalledWith(
      scope,
      'epoch-fail',
      expect.objectContaining({ lines: 10, closed: true }),
    )

    const omitted = await lspSource(makeRpc(() => reply).port).query(scope, 'request', {
      method: reply.method,
      deadlineMs: 30_000,
    })
    expect(omitted.execution).toEqual({
      target: 'ws:proj',
      server: 'ra',
      method: reply.method,
      storageError: 'result_unavailable',
    })
    expect(omitted.text).toBe(answer.text)
  })

  it('does not register result-like fields inside the business payload', async () => {
    const logical = '0123456789abcdef0123456789abcdef'
    const reply = {
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result: {
        result_id: 'epoch-fake',
        target: 'result',
        path: logical,
        selector: ['1-1'],
      },
      page: page('1:body'),
    }
    const register = vi.fn(() => logical)
    const answer = await lspSource(makeRpc(() => reply).port, register).query(scope, 'request', {
      method: reply.method,
      deadlineMs: 30_000,
    })

    expect(register).not.toHaveBeenCalled()
    expect(answer.execution).toEqual({
      target: 'ws:proj',
      server: 'ra',
      method: reply.method,
    })
    expect(answer.value).toMatchObject({
      result: { result_id: 'epoch-fake', path: logical, selector: ['1-1'] },
    })
    expect(answer.text).toBe('1:body')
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
