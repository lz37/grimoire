import { describe, expect, it, vi } from 'vitest'

import { globTool } from '#arcanist/tools/glob'
import { globalTool } from '#arcanist/tools/global'
import { grepTool } from '#arcanist/tools/grep'
import { jobTool } from '#arcanist/tools/job'
import { lspTool } from '#arcanist/tools/lsp'
import { mcpTool } from '#arcanist/tools/mcp'
import { nodeTool } from '#arcanist/tools/node'
import { readTool } from '#arcanist/tools/read'
import { resultTool } from '#arcanist/tools/result'
import { workspaceTool } from '#arcanist/tools/workspace'

import { makeContext } from '../support/context.js'

const source = () => vi.fn(async () => ({ value: {}, text: 'ok' }))

describe('selector tool contracts', () => {
  it('fails unsupported raw before touching a source', async () => {
    const node = source()
    const workspace = source()
    const jobs = source()
    const globals = source()
    const lsp = source()
    const fsGlob = source()
    const fsGrep = source()
    const results = source()
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      node: { list: node, names: async () => [], info: source(), global: source() },
      workspace: {
        list: workspace,
        open: source(),
        close: source(),
        reload: source(),
        status: source(),
      },
      job: { list: jobs, kill: source() },
      global: { list: globals, read: source(), write: source(), edit: source(), delete: source() },
      lsp: { list: lsp, query: source() },
      fs: {
        read: source(),
        write: source(),
        edit: source(),
        delete: source(),
        glob: fsGlob,
        grep: fsGrep,
      },
      results: { list: results, read: source() },
    })

    const refused = [
      [nodeTool, { selector: ['raw'] }, 'node.list'],
      [workspaceTool, { action: 'list', selector: ['raw'] }, 'workspace.list'],
      [jobTool, { action: 'list', selector: ['raw'] }, 'job.list'],
      [globalTool, { action: 'list', selector: ['raw'] }, 'global.list'],
      [lspTool, { action: 'list', selector: ['raw'] }, 'lsp.list'],
      [lspTool, { action: 'diagnostics', path: 'a.ts', selector: ['raw'] }, 'lsp.diagnostics'],
      [
        lspTool,
        { action: 'definition', path: 'a.ts', line: 1, column: 1, selector: ['raw'] },
        'lsp.definition',
      ],
      [
        lspTool,
        { action: 'references', path: 'a.ts', line: 1, column: 1, selector: ['raw'] },
        'lsp.references',
      ],
      [
        lspTool,
        { action: 'hover', path: 'a.ts', line: 1, column: 1, selector: ['raw'] },
        'lsp.hover',
      ],
      [mcpTool, { action: 'list', selector: ['raw'] }, 'mcp.list'],
      [mcpTool, { action: 'resources', server: 'docs', selector: ['raw'] }, 'mcp.resources'],
      [globTool, { path: 'src', pattern: '*.ts', selector: ['raw'] }, 'glob'],
      [grepTool, { path: 'src', pattern: 'x', selector: ['raw'] }, 'grep.content'],
      [grepTool, { path: 'src', pattern: 'x', mode: 'count', selector: ['raw'] }, 'grep.count'],
      [resultTool, { selector: ['raw'] }, 'result.list'],
    ] as const

    for (const [tool, args, action] of refused) {
      await expect(tool.execute(args as never, ctx)).rejects.toMatchObject({
        code: 'bad_frame',
        message: `raw is not supported for ${action}; use an item range`,
        data: {
          reason: 'selector_unsupported',
          field: 'selector',
          kind: 'raw',
          action,
          accepted: ['range'],
        },
      })
    }
    expect(node).not.toHaveBeenCalled()
    expect(workspace).not.toHaveBeenCalled()
    expect(jobs).not.toHaveBeenCalled()
    expect(globals).not.toHaveBeenCalled()
    expect(lsp).not.toHaveBeenCalled()
    expect(fsGlob).not.toHaveBeenCalled()
    expect(fsGrep).not.toHaveBeenCalled()
    expect(results).not.toHaveBeenCalled()
  })

  it('rejects a selector on image reads and non-reading actions', async () => {
    const ctx = makeContext({ anchor: { node: 'dev', workspace: 'proj' } })
    await expect(
      readTool.execute({ path: 'a.png', mode: 'img', selector: ['1-2'] }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'selector_unsupported' } })
    await expect(
      jobTool.execute({ action: 'kill', id: '1-1', selector: ['1-2'] }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'selector_unsupported' } })
  })

  it('replays node and workspace continuations through the grouped tools', async () => {
    const info = source()
    const status = source()
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      node: { list: source(), names: async () => [], info, global: source() },
      workspace: {
        list: source(),
        open: source(),
        close: source(),
        reload: source(),
        status,
      },
    })

    await nodeTool.execute({ name: 'dev', selector: ['301-301'] }, ctx)
    await workspaceTool.execute(
      { action: 'status', node: 'dev', name: 'proj', selector: ['301-301'] },
      ctx,
    )

    expect(info).toHaveBeenCalledWith('dev', ['301-301'])
    expect(status).toHaveBeenCalledWith('dev', 'proj', ['301-301'])
  })

  it('describes raw support per action in every reading tool', () => {
    const cases = [
      [nodeTool, 'node.list'],
      [workspaceTool, 'workspace.list'],
      [jobTool, 'job.list'],
      [globalTool, 'global.list'],
      [lspTool, 'lsp.list'],
      [globTool, 'glob'],
      [grepTool, 'grep.content'],
      [resultTool, 'result.list'],
      [readTool, 'read.text'],
      [mcpTool, 'mcp.list'],
    ] as const

    for (const [tool, action] of cases) {
      const selector = tool.parameters.properties.selector
      expect(selector?.type).toBe('array')
      expect('description' in selector ? selector.description : undefined).toContain(action)
    }
  })
})
