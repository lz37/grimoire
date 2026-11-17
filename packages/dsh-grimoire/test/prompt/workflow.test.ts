import { describe, expect, it } from 'vitest'

import { buildWorkflowSection } from '#dsh-grimoire/prompt/workflow'

import type { ToolSpec } from 'arcanist'

/** One adapter name per tool the workflow text must name. */
const ADAPTERS = [
  'workspace.open',
  'workspace.close',
  'workspace.list',
  'workspace.status',
  'default_target.set',
  'fs.read',
  'fs.write',
  'fs.edit',
  'fs.delete',
  'mcp.list',
  'mcp.tool_describe',
  'mcp.tool_call',
  'mcp.resources',
  'lsp.list',
  'lsp.diagnostics',
  'result.list',
  'result.read',
  'shell.run',
  'job.list',
  'wait.settle',
  'subagent.start',
] as const

const ARGUMENTS = [
  'target',
  'path',
  'timeout',
  'id',
  'selector',
  'server',
  'tool',
  'arguments',
  'uri',
  'workdir',
  'command',
  'run_in_background',
  'description',
  'jobs',
  'subagents',
  'mode',
  'default_target',
  'permissions',
  'targets',
] as const

function spec(adapter: string, name = adapter.replaceAll('.', '_')): ToolSpec {
  const properties = Object.fromEntries(
    ARGUMENTS.map((argument) => [argument, { type: 'string' as const }]),
  )
  return {
    name,
    description: '',
    parameters: { type: 'object', properties: {} },
    contract: {
      name,
      description: '',
      adapter,
      execution: 'sync',
      executionParameter: null,
      interruptible: false,
      resultable: false,
      nextSelectable: false,
      parameters: { type: 'object', properties, required: [], additionalProperties: false },
      advisories: [],
      targetKinds: [],
      selectorProfiles: [],
    },
    execute: async () => {
      throw new Error('not executable')
    },
  }
}

describe('workflow prompt', () => {
  it('derives every named tool from the composed adapters', () => {
    const specs = ADAPTERS.map((adapter) => spec(adapter))
    const renamed = specs.map((entry) =>
      entry.contract?.adapter === 'workspace.open'
        ? spec('workspace.open', 'open_named_workspace')
        : entry,
    )

    const text = buildWorkflowSection(renamed)

    expect(text).toContain('`open_named_workspace` `{target: "node:<node>", path}`')
    expect(text).not.toContain('workspace_open')
    expect(text).toContain('`default_target_set` `{target?}`')
    expect(text).toContain('`mcp_tool_call` runs it')
    expect(text).toContain('`result_read` reads their stored output')
  })

  it('refuses to teach a surface that is missing a required tool', () => {
    expect(() => buildWorkflowSection([spec('workspace.open')])).toThrow(
      'missing from this surface',
    )
  })
})
