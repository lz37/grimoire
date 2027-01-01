import { afterEach, describe, expect, it } from 'vitest'

import { BUILT_IN_TOOL_POLICY, MASKED_TOOL_NAMES } from '#dsh-grimoire/tools/policy'

import { startPlugin } from '../support/plugin.js'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import type { PluginHost } from '../support/plugin.js'

const hosts: PluginHost[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
})

/** A stand-in for one inherited dsh tool; the policy only reads its name. */
function builtin(name: string): ToolDefinition {
  return {
    name,
    description: 'Inherited test tool',
    parameters: {},
    output: { schema: {}, render: () => [] },
    async execute() {
      throw new Error(`unexpected call to inherited tool ${name}`)
    },
  }
}

const EXCLUDED = [
  'working_directory',
  'str_replace_editor',
  'bash',
  'pwsh',
  'read_image',
  'fork',
  'cordis_inspect',
  'document_render',
  'document_convert',
  'document_recalculate',
] as const
// Names the remote surface registers over an inherited dsh tool.
const REPLACED = ['read', 'write', 'edit', 'glob', 'grep', 'apply_patch', 'subagent_fork'] as const
// A `replace` row the flat surface covers with names of its own (`lsp_ls`,
// `lsp_hover`, …): the inherited grouped name is still masked, and no tool of
// that name is registered.
const REPLACED_BY_RENAME = ['lsp'] as const
// The host job family is masked because the node owns jobs. `job_kill` is
// re-provided under its own flat name; the other two have no replacement.
const REPLACED_WITHOUT_REGISTRATION = ['job_output', 'job_list'] as const
const DISABLED = [
  'workflow',
  'skill',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
] as const

/**
 * Built-in tool policy and the mask lifetime it produces.
 *
 * The policy table is a composition decision, not a runtime switch: `replace`
 * names are re-provided by the remote surface, `disabled` names carry the work
 * that unlocks them, and `excluded` names have no unlock because their contract
 * cannot exist off the host. All three must be masked in an agent scope, and
 * the lifetime differs exactly where it should: plugin unload releases the
 * replace masks so a reload can re-register, while disabled and excluded masks
 * stay until dsh disposes the agent itself.
 */
describe('built-in tool policy', () => {
  it('declares excluded tools with a developer reason and no unlock', () => {
    for (const name of EXCLUDED) {
      const entry = BUILT_IN_TOOL_POLICY[name]
      expect(entry.mode).toBe('excluded')
      expect('reason' in entry).toBe(true)
      expect(entry.reason.length).toBeGreaterThan(0)
      // The absence of an unlock is what makes the exclusion permanent.
      expect('unlock' in entry).toBe(false)
    }
  })

  it('excludes the native image tool instead of replacing it', () => {
    const entry = BUILT_IN_TOOL_POLICY.read_image
    expect(entry.mode).toBe('excluded')
    // The exclusion exists because images are read through `read ...:img`.
    expect(entry.reason).toContain('read ...:img')
    expect('unlock' in entry).toBe(false)
    // Excluded is still masked, so no scope can resolve the native tool.
    expect(MASKED_TOOL_NAMES).toContain('read_image')
    expect(MASKED_TOOL_NAMES).toContain('read')
  })

  it('replaces the node-owned job surface', () => {
    for (const name of REPLACED) {
      expect(BUILT_IN_TOOL_POLICY[name].mode).toBe('replace')
    }
  })

  it('keeps the Grimoire-owned shell outside the built-in table', () => {
    // `shell` is a Grimoire registration, not a dsh built-in: it has no policy
    // row and no inherited definition to mask.
    expect(Object.hasOwn(BUILT_IN_TOOL_POLICY, 'shell')).toBe(false)
    expect(MASKED_TOOL_NAMES).not.toContain('shell')
  })

  it('gives every disabled tool a reason and an unlock', () => {
    for (const [name, entry] of Object.entries(BUILT_IN_TOOL_POLICY)) {
      if (entry.mode !== 'disabled' || name === 'run_code') continue
      expect(entry.reason.length).toBeGreaterThan(0)
      expect(entry.unlock.length).toBeGreaterThan(0)
    }
  })

  it('masks replace, disabled, and excluded names but never run_code', () => {
    for (const name of [...REPLACED, ...REPLACED_BY_RENAME, ...DISABLED, ...EXCLUDED]) {
      expect(MASKED_TOOL_NAMES).toContain(name)
    }
    expect(MASKED_TOOL_NAMES).not.toContain('run_code')
    // Inherited surfaces the remote world does not own stay resolvable.
    expect(MASKED_TOOL_NAMES).not.toContain('web_search')
  })
})

describe('mask lifetime', () => {
  it('never resolves a native fork registered after the managed surface', async () => {
    const host = await startPlugin({ trusted: [] })
    hosts.push(host)
    const remote = host.createAgent('remote')
    const managed = host.tool(remote.id, 'subagent_fork')
    expect(managed).toBeDefined()
    const lateFork = builtin('fork')
    const lateAlias = builtin('subagent_fork')
    host.registry.face.register(lateFork)
    host.registry.face.register(lateAlias)
    expect(host.registry.face.get('fork')).toBe(lateFork)
    expect(host.registry.face.get('subagent_fork')).toBe(lateAlias)
    expect(host.tool(remote.id, 'fork')).toBeUndefined()
    expect(host.tool(remote.id, 'subagent_fork')).toBe(managed)
  })

  it('keeps excluded and disabled masks across unload while releasing replace masks', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [...REPLACED, ...REPLACED_BY_RENAME, ...EXCLUDED, ...DISABLED].map(builtin),
    })
    hosts.push(host)

    const agent = host.createAgent('agent-1')
    const installed = host.registry.visible(agent.id)
    for (const name of REPLACED) expect(installed.has(name)).toBe(true)
    for (const name of REPLACED_BY_RENAME) {
      expect(installed.has(name), `${name} is replaced by lsp_* and stays masked`).toBe(false)
    }
    for (const name of REPLACED_WITHOUT_REGISTRATION) {
      expect(installed.has(name), `${name} should stay masked`).toBe(false)
    }
    for (const name of [...EXCLUDED, ...DISABLED]) {
      expect(installed.has(name), `${name} should be masked`).toBe(false)
    }
    expect(host.registry.own(agent.id)).toEqual(
      expect.arrayContaining([...REPLACED, 'job_kill', 'lsp_ls', 'shell']),
    )
    // Images travel through `read ...:img`; no separate replacement exists.
    expect(host.registry.own(agent.id)).not.toContain('read_image')
    // The host shells are excluded, never re-provided under their own names.
    expect(host.registry.own(agent.id)).not.toContain('bash')
    expect(host.registry.own(agent.id)).not.toContain('pwsh')

    await host.close()
    hosts.splice(hosts.indexOf(host), 1)

    // Unload: the remote registrations and the replace masks are gone, so the
    // inherited definitions are visible again — but the excluded and disabled
    // masks are still in that agent's scope.
    const afterUnload = host.registry.visible(agent.id)
    expect(host.registry.own(agent.id)).toHaveLength(0)
    for (const name of REPLACED) expect(afterUnload.has(name)).toBe(true)
    // A rename has no registration to pair with the row, so its inherited name
    // stays masked with the disabled group until the Agent itself is disposed.
    for (const name of REPLACED_BY_RENAME) {
      expect(afterUnload.has(name), `${name} stays masked until disposal`).toBe(false)
    }
    for (const name of REPLACED_WITHOUT_REGISTRATION) {
      expect(afterUnload.has(name), `${name} should stay masked`).toBe(false)
    }
    for (const name of [...EXCLUDED, ...DISABLED]) {
      expect(afterUnload.has(name), `${name} should stay masked`).toBe(false)
    }
  })

  it('releases every mask when the agent itself is disposed', async () => {
    const host = await startPlugin({
      trusted: [],
      tools: [...REPLACED, ...REPLACED_BY_RENAME, ...EXCLUDED, ...DISABLED].map(builtin),
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    expect(host.registry.visible(agent.id).has('working_directory')).toBe(false)

    host.disposeAgent('agent-1')
    const afterDisposal = host.registry.visible(agent.id)
    for (const name of [...REPLACED, ...REPLACED_BY_RENAME, ...EXCLUDED, ...DISABLED]) {
      expect(afterDisposal.has(name), `${name} should be unmasked`).toBe(true)
    }
    await host.close()
    hosts.splice(hosts.indexOf(host), 1)
  })
})
