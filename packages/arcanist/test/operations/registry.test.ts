import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { OPERATIONS } from '#arcanist/operations/index'
import { assertExactAdapters, createContractTools } from '#arcanist/tools/registry'

import { makeContext } from '../support/context.js'

import type { ContractStages } from '#arcanist/tools/pipeline'

const implementedKeys = [
  'code_mode.run',
  'default_target.get',
  'default_target.set',
  'fs.apply_patch',
  'fs.delete',
  'fs.edit',
  'fs.glob',
  'fs.grep',
  'fs.present',
  'fs.read',
  'fs.write',
  'job.kill',
  'job.list',
  'lsp.capabilities',
  'lsp.code_actions',
  'lsp.definition',
  'lsp.diagnostics',
  'lsp.hover',
  'lsp.implementation',
  'lsp.list',
  'lsp.references',
  'lsp.rename',
  'lsp.rename_file',
  'lsp.request',
  'lsp.status',
  'lsp.symbols',
  'lsp.type_definition',
  'mcp.list',
  'mcp.resource',
  'mcp.resources',
  'mcp.tool_call',
  'mcp.tool_describe',
  'memory.delete',
  'memory.edit',
  'memory.forget',
  'memory.recall',
  'memory.retain',
  'node.info',
  'node.list',
  'reload.reply',
  'shell.run',
  'target.reload',
  'transfer.run',
  'wait.settle',
  'workspace.close',
  'workspace.list',
  'workspace.open',
  'workspace.status',
]

const laterKeys = ['subagent.fork', 'subagent.start']

const stages: ContractStages = {
  resolveTarget: () => ({ kind: 'node', node: 'dev' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

describe('P3 operation composition', () => {
  it('binds every core contract and leaves subagent registration to the host', () => {
    expect(Object.keys(OPERATIONS).toSorted()).toEqual(implementedKeys)
    expect(
      CONTRACTS.filter((contract) => !(contract.adapter in OPERATIONS))
        .map((c) => c.adapter)
        .toSorted(),
    ).toEqual(laterKeys)

    const implemented = CONTRACTS.filter((contract) => contract.adapter in OPERATIONS)
    assertExactAdapters(implemented, OPERATIONS)
    const tools = createContractTools(implemented, stages, OPERATIONS)
    expect(tools.map((tool) => tool.name)).toEqual(implemented.map((contract) => contract.name))
    expect(tools.map((tool) => tool.contract)).toEqual(implemented)
  })

  it('runs a real registered operation through validation, target resolution and permission', async () => {
    const write = vi.fn(async () => ({ value: { written: true }, text: 'wrote' }))
    const base = makeContext()
    const authorizeTarget = vi.fn(stages.authorizeTarget)
    const tools = createContractTools(
      CONTRACTS.filter((contract) => contract.name === 'write'),
      {
        resolveTarget: () => ({ kind: 'node', node: 'dev' }),
        authorizeTarget,
      },
      { 'fs.write': OPERATIONS['fs.write'] },
    )

    const outcome = await tools[0].execute(
      { target: 'node:dev', path: '/tmp/a', content: 'new' },
      { ...base, fs: { ...base.fs, write } },
    )

    expect(outcome).toMatchObject({ value: { written: true }, text: 'wrote' })
    expect(write).toHaveBeenCalledWith({ node: 'dev' }, '/tmp/a', 'new')
    expect(authorizeTarget).toHaveBeenCalledOnce()
  })
})
