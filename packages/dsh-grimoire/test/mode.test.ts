import { describe, expect, it } from 'vitest'

import { startPlugin } from './support/plugin.js'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import type { FakeAgent } from './support/plugin.js'

function localTool(name: string): ToolDefinition {
  return {
    name,
    description: `Local ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'null' }, render: () => [] },
    execute: () => Promise.resolve(null),
  }
}

const localRead = localTool('read')
const localBash = localTool('bash')

describe('grimoire mode', () => {
  it('installs only for the configured preset and leaves standard local tools intact', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead, localBash],
      modePreset: 'grimoire',
    })
    try {
      const standard = host.createAgent('standard-1', { agentPreset: 'standard' })
      expect(host.tool(standard.id, 'node_ls')).toBeUndefined()
      expect(host.tool(standard.id, 'ws_ls')).toBeUndefined()
      expect(host.tool(standard.id, 'set_default_target')).toBeUndefined()
      expect(host.tool(standard.id, 'get_default_target')).toBeUndefined()
      expect(host.tool(standard.id, 'read')).toBe(localRead)
      expect(host.tool(standard.id, 'bash')).toBe(localBash)

      const grimoire = host.createAgent('grimoire-1', { agentPreset: 'grimoire' })
      expect(host.tool(grimoire.id, 'node_ls')?.name).toBe('node_ls')
      expect(host.tool(grimoire.id, 'ws_ls')?.name).toBe('ws_ls')
      expect(host.tool(grimoire.id, 'set_default_target')?.name).toBe('set_default_target')
      expect(host.tool(grimoire.id, 'get_default_target')?.name).toBe('get_default_target')
      expect(host.tool(grimoire.id, 'read')).toBeDefined()
      expect(host.tool(grimoire.id, 'read')).not.toBe(localRead)
      expect(host.tool(grimoire.id, 'bash')).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('restores local tools when a live Agent leaves Grimoire and reinstalls on reentry', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead, localBash],
      modePreset: 'grimoire',
    })
    try {
      const agent = host.createAgent('switching', { agentPreset: 'grimoire' })
      let composed = 'grimoire'
      agent.ctx.get = (name) =>
        name === 'agentPresets' ? { composedPreset: () => composed } : undefined
      expect(host.tool(agent.id, 'node_ls')).toBeDefined()
      expect(host.tool(agent.id, 'bash')).toBeUndefined()

      composed = 'standard'
      agent.emit('agent-preset/selected')
      expect(host.tool(agent.id, 'node_ls')).toBeUndefined()
      expect(host.tool(agent.id, 'read')).toBe(localRead)
      expect(host.tool(agent.id, 'bash')).toBe(localBash)

      composed = 'grimoire'
      agent.emit('agent-preset/selected')
      expect(host.tool(agent.id, 'node_ls')).toBeDefined()
      expect(host.tool(agent.id, 'bash')).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('projects standalone tools through a native root for the Agent lifetime', async () => {
    const host = await startPlugin({ trusted: [], tools: [localRead, localBash] })
    let agent: FakeAgent
    try {
      agent = host.createAgent('standalone')
      expect(agent.ctx.tools.get('code_mode')).toBeDefined()
      expect(agent.ctx.tools.get('bash')).toBeUndefined()
    } finally {
      await host.close()
    }
    // The mode releases its remote tools, but the Agent still owns its root.
    expect(agent.ctx.tools.get('code_mode')).toBeUndefined()
    expect(agent.ctx.tools.get('read')).toBe(localRead)
    expect(agent.ctx.tools.get('bash')).toBeUndefined()
  })
})
