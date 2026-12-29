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
const localCodeMode = localTool('code_mode')
const localQuestion = localTool('ask_user_question')

describe('grimoire mode', () => {
  it('keeps disabled Code Mode hidden only in Grimoire, including from children', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead, localBash, localCodeMode, localQuestion],
      codeMode: { enabled: false },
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
      expect(host.tool(standard.id, 'code_mode')).toBe(localCodeMode)

      const grimoire = host.createAgent('grimoire-1', { agentPreset: 'grimoire' })
      expect(host.tool(grimoire.id, 'node_ls')?.name).toBe('node_ls')
      expect(host.tool(grimoire.id, 'ws_ls')?.name).toBe('ws_ls')
      expect(host.tool(grimoire.id, 'set_default_target')?.name).toBe('set_default_target')
      expect(host.tool(grimoire.id, 'get_default_target')?.name).toBe('get_default_target')
      expect(host.tool(grimoire.id, 'read')).toBeDefined()
      expect(host.tool(grimoire.id, 'read')).not.toBe(localRead)
      expect(host.tool(grimoire.id, 'bash')).toBeUndefined()
      expect(host.tool(grimoire.id, 'code_mode')).toBeUndefined()
      expect(host.tool(grimoire.id, 'shell')).toBeDefined()
      expect(host.tool(grimoire.id, 'transfer')).toBeDefined()
      expect(host.tool(grimoire.id, 'ask_user_question')).toBe(localQuestion)

      const child = host.createAgent('child', { agentPreset: 'grimoire', origin: 'subagent' })
      expect(host.tool(child.id, 'code_mode')).toBeUndefined()
      expect(host.tool(child.id, 'shell')).toBeDefined()
      expect(host.tool(child.id, 'transfer')).toBeDefined()
      expect(host.tool(child.id, 'ask_user_question')).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('restores local tools when a live Agent leaves Grimoire and reinstalls on reentry', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead, localBash, localCodeMode],
      codeMode: { enabled: false },
      modePreset: 'grimoire',
    })
    try {
      const agent = host.createAgent('switching', { agentPreset: 'grimoire' })
      let composed = 'grimoire'
      agent.ctx.get = (name) =>
        name === 'agentPresets' ? { composedPreset: () => composed } : undefined
      expect(host.tool(agent.id, 'node_ls')).toBeDefined()
      expect(host.tool(agent.id, 'bash')).toBeUndefined()
      expect(host.tool(agent.id, 'code_mode')).toBeUndefined()

      composed = 'standard'
      agent.emit('agent-preset/selected')
      expect(host.tool(agent.id, 'node_ls')).toBeUndefined()
      expect(host.tool(agent.id, 'read')).toBe(localRead)
      expect(host.tool(agent.id, 'bash')).toBe(localBash)
      expect(host.tool(agent.id, 'code_mode')).toBe(localCodeMode)

      composed = 'grimoire'
      agent.emit('agent-preset/selected')
      expect(host.tool(agent.id, 'node_ls')).toBeDefined()
      expect(host.tool(agent.id, 'bash')).toBeUndefined()
      expect(host.tool(agent.id, 'code_mode')).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('projects standalone tools through a native root for the Agent lifetime', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead, localBash],
      codeMode: { enabled: false },
    })
    let agent: FakeAgent
    try {
      agent = host.createAgent('standalone')
      expect(agent.ctx.tools.get('shell')).toBeDefined()
      expect(agent.ctx.tools.get('bash')).toBeUndefined()
    } finally {
      await host.close()
    }
    // The mode releases its remote tools, but the Agent still owns its root.
    expect(agent.ctx.tools.get('shell')).toBeUndefined()
    expect(agent.ctx.tools.get('read')).toBe(localRead)
    expect(agent.ctx.tools.get('bash')).toBeUndefined()
  })
})
