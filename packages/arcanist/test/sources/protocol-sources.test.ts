import { describe, expect, it, vi } from 'vitest'
import type { RpcPort } from '#arcanist/ports/types'
import { jobSource } from '#arcanist/sources/job'
import { lspSource } from '#arcanist/sources/lsp'
import { mcpSource } from '#arcanist/sources/mcp'
import { shellSource } from '#arcanist/sources/shell'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

describe('mcp source', () => {
  it('lists and calls with a workspace', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return { servers: [{ server: 'files', tools: [{ name: 'read_file' }] }] }
      }
      return { content: [{ type: 'text', text: 'ok' }], isError: false }
    })
    const source = mcpSource(port)

    const list = await source.list(scope)
    expect(list.content[0]).toEqual({ type: 'text', text: 'files: read_file' })

    const call = await source.call(scope, 'files', 'read_file', { path: '/tmp/a' })
    expect(call.content[0]).toEqual({ type: 'text', text: 'ok' })

    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'mcp.list', { workspace: 'proj' })
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: { path: '/tmp/a' },
    })
  })

  it('requires a workspace', async () => {
    const source = mcpSource({ request: vi.fn() })
    await expect(source.list({ node: 'dev' })).rejects.toMatchObject({ code: 'target_required' })
  })
})

describe('lsp source', () => {
  it('renders diagnostics and navigation', async () => {
    const { port } = makeRpc((_node, method) => {
      if (method === 'workspace.status') return { lsp: [{ name: 'pyright', status: 'running' }] }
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
    expect(list.content[0]).toEqual({ type: 'text', text: 'pyright (running)' })

    const diag = await source.query(scope, 'diagnostics', { path: 'src/a.ts' })
    expect(diag.content[0]).toEqual({ type: 'text', text: 'pyright: 3: x' })

    const def = await source.query(scope, 'definition', { path: 'src/a.ts', line: 4, column: 2 })
    expect(def.content[0]).toEqual({ type: 'text', text: 'pyright: /x/a.ts:3:1' })
  })
})

describe('shell source', () => {
  it('runs and starts jobs', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'shell.start') return { job: 'dev:job1' }
      return { resolved_as: 'bash', exit_code: 0, stdout: 'ok', stderr: '' }
    })
    const source = shellSource(port)

    const run = await source.run(scope, { workdir: 'src', command: 'true' })
    expect(run.content[0]).toEqual({ type: 'text', text: '[exit 0]\nok' })

    const bg = await source.run(scope, {
      workdir: 'src',
      command: 'sleep 1',
      runInBackground: true,
    })
    expect(bg.content[0]).toEqual({ type: 'text', text: 'started dev:job1' })

    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      workspace: 'proj',
    })
  })
})

describe('job source', () => {
  it('reads output and kills a job', async () => {
    const { port } = makeRpc((_node, method) => {
      if (method === 'job.output') {
        return {
          chunks: [
            { seq: 0, stream: 'stdout', data: 'hello' },
            { seq: 1, stream: 'stdout', data: ' world' },
          ],
          next_seq: 2,
          lossy: false,
        }
      }
      return { killed: true }
    })
    const source = jobSource(port)

    const output = await source.output({ jobId: 'dev:job1' })
    expect(output.content[0]).toEqual({ type: 'text', text: 'hello world' })

    const killed = await source.kill({ jobId: 'dev:job1' })
    expect(killed.content[0]).toEqual({ type: 'text', text: 'killed dev:job1' })
  })
})
