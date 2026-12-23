import { describe, expect, it } from 'vitest'

import { startPlugin } from './support/plugin.js'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const localRead = { name: 'read' } as ToolDefinition

describe('grimoire mode', () => {
  it('installs only for the configured preset and leaves standard local tools intact', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [localRead],
      modePreset: 'grimoire',
    })
    try {
      const standard = host.createAgent('standard-1', { agentPreset: 'standard' })
      expect(host.tool(standard.id, 'node_ls')).toBeUndefined()
      expect(host.tool(standard.id, 'ws_ls')).toBeUndefined()
      expect(host.tool(standard.id, 'set_default_target')).toBeUndefined()
      expect(host.tool(standard.id, 'get_default_target')).toBeUndefined()
      expect(host.tool(standard.id, 'read')?.name).toBe('read')
      expect(host.registry.restrictionCount(standard.id)).toBe(0)

      const grimoire = host.createAgent('grimoire-1', { agentPreset: 'grimoire' })
      expect(host.tool(grimoire.id, 'node_ls')?.name).toBe('node_ls')
      expect(host.tool(grimoire.id, 'ws_ls')?.name).toBe('ws_ls')
      expect(host.tool(grimoire.id, 'set_default_target')?.name).toBe('set_default_target')
      expect(host.tool(grimoire.id, 'get_default_target')?.name).toBe('get_default_target')
      expect(host.tool(grimoire.id, 'read')?.name).toBe('read')
      expect(host.registry.restrictionCount(grimoire.id)).toBeGreaterThan(0)
    } finally {
      await host.close()
    }
  })
})
