import { CONTRACTS } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { buildWorkflowSection } from '#dsh-grimoire/prompt/workflow'

describe('workflow prompt', () => {
  it('advertises the forty-tool Grimoire surface and teaches result reads through read', () => {
    expect(CONTRACTS).toHaveLength(40)
    const names = CONTRACTS.map(({ name }) => name)
    expect(names).not.toContain('result_ls')
    expect(names).not.toContain('result_read')
    const adapters = CONTRACTS.map(({ adapter }) => adapter)
    expect(adapters).not.toContain('result.list')
    expect(adapters).not.toContain('result.read')
    const core = CONTRACTS.filter((contract) => contract.adapter !== 'subagent.start')
    expect(() => buildWorkflowSection(core)).toThrow('missing Grimoire tools: subagent')
    const text = buildWorkflowSection([...core, { name: 'subagent' }])
    expect(text).toContain('`subagent` inherits neither defaults nor permissions')
    expect(text).toContain('`default_target`')
    expect(text).toContain("`get_default_target` `{}` reads this agent's default target")
    expect(text).toContain('`{target: ...}`')
    expect(text).toContain('`{target: null}`')
    expect(text).toContain('`workspace_ambiguous`')
    expect(text).toContain('`target_missing`')
    expect(text).not.toContain('`ws_ambiguous`')
    expect(text).toContain('`mcp_tool_call` runs it')
    expect(text).toContain('`result` is a read-only resource target')
    expect(text).toContain('never an execution target or a default')
    expect(text).toContain('`read` `{target: "result", path: "."}`')
    expect(text).toContain('`read` `{target: "result", path: "<opaque-id>", selector?}`')
    expect(text).toContain('opaque 32-character lowercase hex logical ID')
    expect(text).toContain('replace only `selector`')
    expect(text).toContain('current tool permission, and original execution ownership')
    expect(text).toContain('an ID alone grants nothing')
    expect(text).toContain('Result list rows put the logical `path` in the ID column.')
    expect(text).toContain('`glob` and `grep` may omit `path`')
    expect(text).toContain('do not invent a path')
    expect(text).toContain('defaults to 10000')
    expect(text).toContain('defaults to 120000 ms')
    expect(text).toContain('to 60000 ms')
    expect(text).toContain('30 seconds (60 for diagnostics and reload)')
    expect(text).toContain('defaults to 30000 ms')
    expect(text).not.toContain('result_read')
    expect(text).not.toContain('result_ls')
    expect(text).not.toMatch(/sandbox|code_mode|code mode/iu)
  })

  it('uses the public name for the adapter and rejects duplicate registrations', () => {
    const renamed = CONTRACTS.map((contract) =>
      contract.adapter === 'workspace.open'
        ? { ...contract, name: 'open_named_workspace' }
        : contract,
    )
    expect(buildWorkflowSection(renamed, renamed)).toContain(
      '`open_named_workspace` `{target: "node:<node>", path}`',
    )
    expect(() => buildWorkflowSection([...CONTRACTS, { name: 'read' }])).toThrow(
      'duplicate Grimoire tool: read',
    )
  })

  it('refuses an incomplete catalog even when every declaration has an executor', () => {
    const incomplete = CONTRACTS.filter(({ adapter }) => adapter !== 'workspace.open')
    expect(() => buildWorkflowSection(incomplete, incomplete)).toThrow('missing from this surface')
    const drift = CONTRACTS.map((contract) =>
      contract.adapter === 'workspace.open'
        ? { ...contract, parameters: { ...contract.parameters, properties: {} } }
        : contract,
    )
    expect(() => buildWorkflowSection(drift, drift)).toThrow('teaches target for workspace.open')
    const strict = CONTRACTS.map((contract) => {
      const { parameters } = contract
      const permissions = parameters.properties['permissions']
      if (contract.adapter !== 'subagent.start' || permissions?.type !== 'object') return contract
      return {
        ...contract,
        parameters: {
          ...parameters,
          properties: {
            ...parameters.properties,
            permissions: { ...permissions, required: ['allow'] },
          },
        },
      }
    })
    expect(() => buildWorkflowSection(strict, strict)).toThrow('optional allow')
    const getterWithInput = CONTRACTS.map((contract) =>
      contract.adapter === 'default_target.get'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              properties: { target: { type: 'string' as const } },
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(getterWithInput, getterWithInput)).toThrow(
      'get_default_target to accept no arguments',
    )
  })

  it('refuses required defaulted arguments, separate result tools, and read drift', () => {
    const requiredWorkdir = CONTRACTS.map((contract) =>
      contract.adapter === 'shell.run'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'workdir'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredWorkdir, requiredWorkdir)).toThrow(
      'default workdir and timeout',
    )
    const requiredTimeout = CONTRACTS.map((contract) =>
      contract.adapter === 'lsp.list'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'timeout'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredTimeout, requiredTimeout)).toThrow(
      'default timeout when omitted',
    )
    const read = CONTRACTS.find((contract) => contract.adapter === 'fs.read')
    expect(read).toBeDefined()
    const retired = { ...read!, name: 'result_ls', adapter: 'result.list' }
    expect(() =>
      buildWorkflowSection([...CONTRACTS, { name: 'result_ls' }], [...CONTRACTS, retired]),
    ).toThrow('retired result tool result.list')
    const requiredTarget = CONTRACTS.map((contract) =>
      contract.adapter === 'fs.read'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'target'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredTarget, requiredTarget)).toThrow(
      'read-only result target with a required path',
    )
  })
})
