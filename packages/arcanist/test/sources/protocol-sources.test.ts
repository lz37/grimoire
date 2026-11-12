import { describe, expect, it, vi } from 'vitest'

import { fsSource } from '#arcanist/sources/fs'
import { jobSource } from '#arcanist/sources/job'
import { lspSource } from '#arcanist/sources/lsp'
import { mcpSource } from '#arcanist/sources/mcp'
import { DEFAULT_SHELL_TIMEOUT_MS, shellSource } from '#arcanist/sources/shell'

import type { RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

const mcpFacts = {
  bytes_seen: 2,
  bytes_kept: 2,
  total_lines: 1,
  head_dropped: false,
  partial_first_line: false,
  source_complete: true,
}

describe('mcp source', () => {
  it('lists and calls with a workspace', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return { servers: [{ server: 'files', tools: [{ name: 'read_file' }] }] }
      }
      if (method === 'mcp.resources') {
        return {
          servers: [
            {
              server: 'files',
              resources: [{ uri: 'file:///tmp/a.txt', mimeType: 'text/plain' }],
              templates: [],
            },
          ],
        }
      }
      return {
        value: { content: [{ type: 'text', text: 'ok' }], isError: false },
        facts: mcpFacts,
      }
    })
    const source = mcpSource(port)

    const list = await source.list(scope, 'files')
    expect(list.text).toBe('files: tools [read_file]')

    const resources = await source.resources(scope, 'files')
    expect(resources.text).toBe('files: resources [file:///tmp/a.txt] templates [none]')

    const call = await source.call(scope, 'files', 'read_file', { path: '/tmp/a' })
    expect(call.text).toBe('ok')

    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'mcp.list', {
      workspace: 'proj',
      servers: ['files'],
    })
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'mcp.resources', {
      workspace: 'proj',
      servers: ['files'],
    })
    expect(request).toHaveBeenNthCalledWith(3, 'dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: { path: '/tmp/a' },
      max_bytes: 51200,
    })
  })

  it('keeps a fitting answer as the upstream value and its own body', async () => {
    const upstream = {
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    }
    const { port } = makeRpc(() => ({ value: upstream, facts: mcpFacts }))
    const source = mcpSource(port)

    const call = await source.call(scope, 'files', 'read_file', {}, 4096)

    expect(call.value).toBe(upstream)
    expect(call.text).toBe('first\nsecond')
  })

  it('renders a stored answer as its tail, its skipped blocks and a result hint', async () => {
    const summary = {
      result: 'tail line\n',
      bytes: 70_000,
      complete: true,
      parts: [
        { index: 0, kind: 'text', bytes: 69_984, stored: true },
        { index: 1, kind: 'image', mime: 'image/png', bytes: 16, stored: false },
      ],
    }
    const facts = {
      ...mcpFacts,
      bytes_seen: 70_000,
      bytes_kept: 70_000,
      total_lines: 1_200,
    }
    const { port, request } = makeRpc(() => ({
      value: summary,
      id: '3-1k',
      facts,
    }))
    const source = mcpSource(port)

    const call = await source.call(scope, 'files', 'read_file', {})

    expect(call.value).toBe(summary)
    expect(call.text).toContain('tail line')
    expect(call.text).toContain('1 block(s) not stored: image image/png (16 B)')
    expect(call.text).toContain(
      '1200 lines stored; read with result { node: "dev", id: "3-1k", selector: ["-200"] }',
    )
    expect(request).toHaveBeenCalledWith('dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: {},
      max_bytes: 51200,
    })
  })

  it('bounds a resource read the same way', async () => {
    const summary = {
      result: 'body\n',
      bytes: 4,
      complete: true,
      parts: [{ index: 0, kind: 'text', bytes: 4, stored: true }],
    }
    const { port } = makeRpc(() => ({ value: summary, id: '4-2k', facts: mcpFacts }))
    const source = mcpSource(port)

    const read = await source.resource(scope, 'files', 'file:///tmp/a.txt', undefined, 8192)

    expect(read.value).toBe(summary)
    expect(read.text).toContain('read with result { node: "dev", id: "4-2k"')
  })

  it('renders a text resource continuation from the node selector', async () => {
    const { port } = makeRpc(() => ({
      value: {
        server: 'files',
        contents: [{ uri: 'file:///tmp/a.txt', text: '1:a' }],
        first_line: 1,
        last_line: 1,
        total_lines: 301,
        truncated: true,
        next_selector: ['2-301'],
      },
      facts: mcpFacts,
    }))
    const source = mcpSource(port)
    const read = await source.resource(scope, 'files', 'file:///tmp/a.txt')

    expect(read.text).toContain('1:a')
    expect(read.text).toContain(
      'next: mcp { action: "resource", server: "files", uri: "file:///tmp/a.txt", selector: ["2-301"] }',
    )
  })

  it('projects the describe sdk text instead of stringified JSON', async () => {
    const sdk = '## read_file\n\ntype Files_ReadFileArgs = Record<string, unknown>;\n'
    const { port, request } = makeRpc(() => ({
      tool: { name: 'read_file' },
      sdk,
    }))
    const source = mcpSource(port)

    const described = await source.describe(scope, 'files', 'read_file')

    expect(described.text).toBe(sdk)
    expect(request).toHaveBeenCalledWith('dev', 'mcp.describe', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
    })
  })

  it('requires a workspace', async () => {
    const source = mcpSource({ request: vi.fn() })
    await expect(source.list({ node: 'dev' })).rejects.toMatchObject({ code: 'target_required' })
  })
})

describe('lsp source', () => {
  it('renders diagnostics and navigation', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'workspace.status') return { lsp: [{ server: 'pyright', status: 'running' }] }
      if (method === 'lsp.diagnostics') {
        return {
          servers: [
            { server: 'pyright', diagnostics: [{ message: 'x', range: { start: { line: 2 } } }] },
          ],
        }
      }
      return {
        servers: [{ server: 'pyright', locations: [{ path: '/x/a.ts', line: 3, column: 1 }] }],
      }
    })
    const source = lspSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe('pyright (running)')

    const diag = await source.query(scope, 'diagnostics', { path: 'src/a.ts' })
    expect(diag.text).toBe('pyright: 3: x')

    const def = await source.query(scope, 'definition', { path: 'src/a.ts', line: 4, column: 2 })
    expect(def.text).toBe('pyright: /x/a.ts:3:1')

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

describe('shell source', () => {
  it('runs and starts jobs', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'shell.start') {
        return { resolved_as: 'bash', id: '3-1k', workdir: '/roots/dev/proj/src' }
      }
      return {
        resolved_as: 'bash',
        tail: { stdout: 'ok', stderr: '' },
        facts: {
          bytes_seen: 2,
          bytes_kept: 2,
          total_lines: 1,
          head_dropped: false,
          partial_first_line: false,
          source_complete: true,
          exit_code: 0,
        },
      }
    })
    const source = shellSource(port)

    const run = await source.run(scope, { workdir: 'src', command: 'true' })
    expect(run.text).toBe('[exit 0]\nok')

    const bg = await source.run(scope, {
      workdir: 'src',
      command: 'sleep 1',
      runInBackground: true,
    })
    expect(bg.text).toContain('started 3-1k')
    // The id is the job's stored result: one name for `job`, `result` and the
    // `job_finished` notice.
    expect(bg.value).toMatchObject({ id: '3-1k', resolved_as: 'bash' })

    // `shell.run` has no "no budget" state on the wire: the node kills the
    // command at its own timeout, so an omitted tool budget still crosses as one.
    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      timeout_ms: DEFAULT_SHELL_TIMEOUT_MS,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })
  })
})

describe('job source', () => {
  it('lists and kills a job, leaving its output to result', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'job.list') {
        return {
          jobs: [
            {
              id: '3-1k',
              kind: 'bash',
              label: 'x',
              status: 'running',
              started_at: 1,
              bytes: 64,
              lines: 2,
            },
          ],
        }
      }
      return {
        outcome: 'cancellation-requested',
        job: {
          id: '3-1k',
          kind: 'bash',
          label: 'x',
          status: 'stopping',
          started_at: 1,
          bytes: 64,
          lines: 2,
        },
      }
    })
    const source = jobSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe('3-1k (running) bash: x — 64 B, 2 lines')
    expect(request).toHaveBeenCalledWith('dev', 'job.list', {})

    // The id is the job's result, so killing is addressed by it and the node
    // travels in the scope rather than inside the id.
    const killed = await source.kill({ node: 'dev', id: '3-1k' })
    expect(killed.text).toBe('killed 3-1k (cancellation-requested)')
    expect(request).toHaveBeenLastCalledWith('dev', 'job.kill', { id: '3-1k' })
  })
})

describe('fs source wire shape', () => {
  it('crosses the selector and the budget, never a window', async () => {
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
      maxBytes: 8192,
      mode: 'text',
    })

    expect(outcome.text).toBe('100:a\n101:b')
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['100-200'],
      max_bytes: 8192,
    })
    // The old window fields are gone from the request, not merely unused.
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(Object.keys(params).sort()).toEqual(['max_bytes', 'path', 'selector', 'workspace'])
  })
})
