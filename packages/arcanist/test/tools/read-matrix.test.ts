import { describe, expect, it, vi } from 'vitest'

import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { selectorProperty, selectorPropertyForActions } from '#arcanist/selection/schema'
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

import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { SelectorProperty } from '#arcanist/selection/schema'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext, ToolSpec } from '#arcanist/tools/spec'

const scope = { node: 'dev', workspace: 'proj', root: '/srv' }
const ok = async (): Promise<Produced> => ({ value: {}, text: 'a\n↳b' })
type Source = (...args: unknown[]) => Promise<Produced>

interface Row {
  readonly action: string
  readonly capability: ReadCapability
  readonly schema: SelectorProperty
  readonly toolSchema: ToolSpec['parameters']
  readonly context: (source: Source) => ToolContext
  readonly call: (ctx: ToolContext, selector: readonly string[]) => Promise<Produced>
}

const base = (): ToolContext => makeContext()

const rows: readonly Row[] = [
  {
    action: 'read.text',
    capability: READ_CAPABILITIES['read.text'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['read.text'],
      READ_CAPABILITIES['read.directory'],
    ]),
    toolSchema: readTool.parameters,
    context: (source) => makeContext({ anchor: scope, fs: { ...base().fs, read: source } }),
    call: (ctx, selector) => readTool.execute({ path: 'a.txt', selector }, ctx),
  },
  {
    action: 'read.directory',
    capability: READ_CAPABILITIES['read.directory'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['read.text'],
      READ_CAPABILITIES['read.directory'],
    ]),
    toolSchema: readTool.parameters,
    context: (source) => makeContext({ anchor: scope, fs: { ...base().fs, read: source } }),
    call: (ctx, selector) => readTool.execute({ path: 'dir', selector }, ctx),
  },
  {
    action: 'result.read',
    capability: READ_CAPABILITIES['result.read'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['result.read'],
      READ_CAPABILITIES['result.list'],
    ]),
    toolSchema: resultTool.parameters,
    context: (source) =>
      makeContext({ anchor: scope, results: { ...base().results, read: source } }),
    call: (ctx, selector) => resultTool.execute({ id: '1-1', selector }, ctx),
  },
  {
    action: 'result.list',
    capability: READ_CAPABILITIES['result.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['result.read'],
      READ_CAPABILITIES['result.list'],
    ]),
    toolSchema: resultTool.parameters,
    context: (source) =>
      makeContext({ anchor: scope, results: { ...base().results, list: source } }),
    call: (ctx, selector) => resultTool.execute({ selector }, ctx),
  },
  {
    action: 'global.read',
    capability: READ_CAPABILITIES['global.read'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['global.list'],
      READ_CAPABILITIES['global.read'],
    ]),
    toolSchema: globalTool.parameters,
    context: (source) => makeContext({ anchor: scope, global: { ...base().global, read: source } }),
    call: (ctx, selector) =>
      globalTool.execute({ action: 'read', file: 'AGENTS.md', selector }, ctx),
  },
  {
    action: 'global.list',
    capability: READ_CAPABILITIES['global.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['global.list'],
      READ_CAPABILITIES['global.read'],
    ]),
    toolSchema: globalTool.parameters,
    context: (source) => makeContext({ anchor: scope, global: { ...base().global, list: source } }),
    call: (ctx, selector) => globalTool.execute({ action: 'list', selector }, ctx),
  },
  {
    action: 'node.list',
    capability: READ_CAPABILITIES['node.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['node.list'],
      READ_CAPABILITIES['node.info'],
    ]),
    toolSchema: nodeTool.parameters,
    context: (source) => makeContext({ anchor: scope, node: { ...base().node, list: source } }),
    call: (ctx, selector) => nodeTool.execute({ selector }, ctx),
  },
  {
    action: 'workspace.list',
    capability: READ_CAPABILITIES['workspace.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['workspace.list'],
      READ_CAPABILITIES['workspace.status'],
    ]),
    toolSchema: workspaceTool.parameters,
    context: (source) =>
      makeContext({ anchor: scope, workspace: { ...base().workspace, list: source } }),
    call: (ctx, selector) => workspaceTool.execute({ action: 'list', selector }, ctx),
  },
  {
    action: 'job.list',
    capability: READ_CAPABILITIES['job.list'],
    schema: selectorProperty(READ_CAPABILITIES['job.list']),
    toolSchema: jobTool.parameters,
    context: (source) => makeContext({ anchor: scope, job: { ...base().job, list: source } }),
    call: (ctx, selector) => jobTool.execute({ action: 'list', selector }, ctx),
  },
  {
    action: 'mcp.list',
    capability: READ_CAPABILITIES['mcp.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['mcp.list'],
      READ_CAPABILITIES['mcp.tool_describe'],
      READ_CAPABILITIES['mcp.resources'],
      READ_CAPABILITIES['mcp.resource.text'],
    ]),
    toolSchema: mcpTool.parameters,
    context: (source) => makeContext({ anchor: scope, mcp: { ...base().mcp, list: source } }),
    call: (ctx, selector) => mcpTool.execute({ action: 'list', server: 'e2e', selector }, ctx),
  },
  {
    action: 'mcp.resources',
    capability: READ_CAPABILITIES['mcp.resources'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['mcp.list'],
      READ_CAPABILITIES['mcp.tool_describe'],
      READ_CAPABILITIES['mcp.resources'],
      READ_CAPABILITIES['mcp.resource.text'],
    ]),
    toolSchema: mcpTool.parameters,
    context: (source) => makeContext({ anchor: scope, mcp: { ...base().mcp, resources: source } }),
    call: (ctx, selector) => mcpTool.execute({ action: 'resources', server: 'e2e', selector }, ctx),
  },
  {
    action: 'mcp.resource.text',
    capability: READ_CAPABILITIES['mcp.resource.text'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['mcp.list'],
      READ_CAPABILITIES['mcp.tool_describe'],
      READ_CAPABILITIES['mcp.resources'],
      READ_CAPABILITIES['mcp.resource.text'],
    ]),
    toolSchema: mcpTool.parameters,
    context: (source) => makeContext({ anchor: scope, mcp: { ...base().mcp, resource: source } }),
    call: (ctx, selector) =>
      mcpTool.execute({ action: 'resource', server: 'e2e', uri: 'memo://text', selector }, ctx),
  },
  {
    action: 'lsp.list',
    capability: READ_CAPABILITIES['lsp.list'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.diagnostics'],
      READ_CAPABILITIES['lsp.definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.hover'],
    ]),
    toolSchema: lspTool.parameters,
    context: (source) => makeContext({ anchor: scope, lsp: { ...base().lsp, list: source } }),
    call: (ctx, selector) => lspTool.execute({ action: 'list', selector }, ctx),
  },
  {
    action: 'lsp.diagnostics',
    capability: READ_CAPABILITIES['lsp.diagnostics'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.diagnostics'],
      READ_CAPABILITIES['lsp.definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.hover'],
    ]),
    toolSchema: lspTool.parameters,
    context: (source) => makeContext({ anchor: scope, lsp: { ...base().lsp, query: source } }),
    call: (ctx, selector) =>
      lspTool.execute({ action: 'diagnostics', path: 'a.ts', selector }, ctx),
  },
  {
    action: 'lsp.definition',
    capability: READ_CAPABILITIES['lsp.definition'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.diagnostics'],
      READ_CAPABILITIES['lsp.definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.hover'],
    ]),
    toolSchema: lspTool.parameters,
    context: (source) => makeContext({ anchor: scope, lsp: { ...base().lsp, query: source } }),
    call: (ctx, selector) =>
      lspTool.execute({ action: 'definition', path: 'a.ts', line: 1, column: 1, selector }, ctx),
  },
  {
    action: 'lsp.references',
    capability: READ_CAPABILITIES['lsp.references'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.diagnostics'],
      READ_CAPABILITIES['lsp.definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.hover'],
    ]),
    toolSchema: lspTool.parameters,
    context: (source) => makeContext({ anchor: scope, lsp: { ...base().lsp, query: source } }),
    call: (ctx, selector) =>
      lspTool.execute({ action: 'references', path: 'a.ts', line: 1, column: 1, selector }, ctx),
  },
  {
    action: 'lsp.hover',
    capability: READ_CAPABILITIES['lsp.hover'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['lsp.list'],
      READ_CAPABILITIES['lsp.diagnostics'],
      READ_CAPABILITIES['lsp.definition'],
      READ_CAPABILITIES['lsp.references'],
      READ_CAPABILITIES['lsp.hover'],
    ]),
    toolSchema: lspTool.parameters,
    context: (source) => makeContext({ anchor: scope, lsp: { ...base().lsp, query: source } }),
    call: (ctx, selector) =>
      lspTool.execute({ action: 'hover', path: 'a.ts', line: 1, column: 1, selector }, ctx),
  },
  {
    action: 'glob',
    capability: READ_CAPABILITIES.glob,
    schema: selectorProperty(READ_CAPABILITIES.glob),
    toolSchema: globTool.parameters,
    context: (source) => makeContext({ anchor: scope, fs: { ...base().fs, glob: source } }),
    call: (ctx, selector) => globTool.execute({ path: '.', pattern: '*.ts', selector }, ctx),
  },
  {
    action: 'grep.content',
    capability: READ_CAPABILITIES['grep.content'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['grep.content'],
      READ_CAPABILITIES['grep.count'],
    ]),
    toolSchema: grepTool.parameters,
    context: (source) => makeContext({ anchor: scope, fs: { ...base().fs, grep: source } }),
    call: (ctx, selector) => grepTool.execute({ path: '.', pattern: 'x', selector }, ctx),
  },
  {
    action: 'grep.count',
    capability: READ_CAPABILITIES['grep.count'],
    schema: selectorPropertyForActions([
      READ_CAPABILITIES['grep.content'],
      READ_CAPABILITIES['grep.count'],
    ]),
    toolSchema: grepTool.parameters,
    context: (source) => makeContext({ anchor: scope, fs: { ...base().fs, grep: source } }),
    call: (ctx, selector) =>
      grepTool.execute({ path: '.', pattern: 'x', mode: 'count', selector }, ctx),
  },
]

describe('READ_CONTRACT_MATRIX over real ToolSpecs', () => {
  it('pins every action schema and description', () => {
    for (const row of rows) {
      expect(row.toolSchema.properties?.selector).toEqual(row.schema)
      expect(row.toolSchema.properties?.selector?.description).toContain(`${row.action}:`)
    }
  })

  it('rejects raw on every item action before the source, except the node-decided directory read', async () => {
    for (const row of rows) {
      if (row.action === 'read.directory') {
        // The user chose to keep the frozen API: the node stats the path and
        // rejects raw for a directory after that one source call.
        const source = vi.fn(async () => {
          throw Object.assign(new Error('raw is not supported for read.directory'), {
            code: 'bad_frame',
            data: {
              reason: 'selector_unsupported',
              kind: 'raw',
              action: 'read.directory',
              accepted: ['range'],
            },
          })
        })
        const failure = await row.call(row.context(source), ['raw']).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(failure).toMatchObject({
          code: 'bad_frame',
          data: { reason: 'selector_unsupported', action: 'read.directory' },
        })
        expect(source).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(source.mock.calls[0])).toContain('"raw"')
        continue
      }
      const source = vi.fn(ok)
      const ctx = row.context(source)
      if (row.capability.raw) {
        const outcome = await row.call(ctx, ['raw'])
        expect(source).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(source.mock.calls[0])).toContain('"raw"')
        expect(outcome.text).toBe('a\n↳b')
      } else {
        const failure = await row.call(ctx, ['raw']).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(failure, row.action).toMatchObject({
          code: 'bad_frame',
          data: {
            reason: 'selector_unsupported',
            kind: 'raw',
            action: row.action,
            accepted: ['range'],
          },
        })
        expect(source).not.toHaveBeenCalled()
      }
    }
  })
})
