import { CONTRACTS } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { buildWorkflowSection } from '#dsh-grimoire/prompt/workflow'

describe('workflow prompt', () => {
  it('requires the host-owned subagent alongside the core executors', () => {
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
    expect(text).toContain('`result_read` reads their stored output')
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
})
