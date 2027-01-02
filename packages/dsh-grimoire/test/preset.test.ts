import { waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_PRESET_CONFIG, grimoirePreset } from '#dsh-grimoire/host/preset'

import { startPlugin } from './support/plugin.js'

import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'

import type { PluginHost } from './support/plugin.js'

/**
 * Registry double: records declarations and their retraction.
 */
interface RegistryDouble {
  list(): Promise<readonly { readonly id: string }[]>
  register(definition: PresetDefinition): Promise<() => Promise<void>>
}

const hosts: PluginHost[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
})

const start = async (options: Parameters<typeof startPlugin>[0]): Promise<PluginHost> => {
  const host = await startPlugin(options)
  hosts.push(host)
  return host
}

const recording = (): {
  readonly agentPresets: RegistryDouble
  readonly registered: PresetDefinition[]
  readonly retracted: string[]
} => {
  const registered: PresetDefinition[] = []
  const retracted: string[] = []
  return {
    registered,
    retracted,
    agentPresets: {
      async list() {
        return []
      },
      async register(definition) {
        registered.push(definition)
        return async () => {
          retracted.push(definition.id)
        }
      },
    },
  }
}

/**
 * The preset this plugin declares, and the two facts that make it a declaration
 * rather than a runtime: it exists only where a registry does, and it goes away
 * with that service.
 *
 * What the declaration must never get wrong is the coupling: the mode row's
 * `preset` and the declaration id are written in two places, and a mismatch makes
 * a grimoire session silently keep every local tool. The rest of the rows are
 * asserted where they encode a decision rather than a copy — the cleared host
 * instruction chain, and the absence of the local execution rows.
 */
describe('the bundled declaration', () => {
  it('declares the mode row for its own id', () => {
    for (const id of ['grimoire', 'remote-only']) {
      const definition = grimoirePreset({ ...DEFAULT_PRESET_CONFIG, id })
      expect(definition.id).toBe(id)
      expect(definition.plugins.find((row) => row.name === 'dsh-grimoire/mode')?.config).toEqual({
        preset: id,
      })
    }
  })

  it('clears the host instruction chain a remote session must not inherit', () => {
    const definition = grimoirePreset(DEFAULT_PRESET_CONFIG)
    const instructions = definition.plugins.find(
      (row) => row.name === '@deepseek-ai/dsh-agent-instructions',
    )
    expect(instructions?.config).toMatchObject({
      instructionFileCandidates: [],
      localInstructionFileCandidates: [],
    })
  })

  it('selects direct remote tools even when a deployment defaults to PTC', () => {
    const names = grimoirePreset(DEFAULT_PRESET_CONFIG).plugins.map((row) => row.name)
    expect(names).toContain('@deepseek-ai/dsh-tool-registry-native')
    for (const local of [
      '@deepseek-ai/dsh-tool-registry-ptc',
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-jobs',
    ]) {
      expect(names).not.toContain(local)
    }
  })

  it('lets Modify Memory own its commands without changing delegation or the default preset', () => {
    const preset = grimoirePreset({ ...DEFAULT_PRESET_CONFIG, modifyMemory: { mode: 'strict' } })
    expect(preset.plugins.find((row) => row.id === 'compaction')?.config).toEqual([
      {
        id: 'modify-memory',
        name: 'dsh-modify-memory',
        config: { mode: 'strict', archive: false },
      },
    ])
    const basic = grimoirePreset(DEFAULT_PRESET_CONFIG)
    expect(basic.plugins.find((row) => row.id === 'compaction')?.config).toContainEqual({
      id: 'command-compact',
      name: '@deepseek-ai/dsh-command-compact',
    })
    expect(preset.plugins.some((row) => row.id === 'delegation')).toBe(true)
    expect(() =>
      grimoirePreset({ ...DEFAULT_PRESET_CONFIG, groups: false, modifyMemory: {} }),
    ).toThrow(/requires preset.groups/)
  })
  it('keeps only the required rows when the optional groups are off', () => {
    const lean = grimoirePreset({ ...DEFAULT_PRESET_CONFIG, groups: false }).plugins
    expect(lean.some((row) => row.group === true)).toBe(false)
    expect(lean.map((row) => row.name)).toContain('dsh-grimoire/mode')
  })
})

describe('registration', () => {
  it('registers once where a registry exists and retracts before unload finishes', async () => {
    const { agentPresets, registered, retracted } = recording()
    const host = await start({ trusted: [], services: { agentPresets } })
    await waitFor(() => registered.length === 1)
    expect(registered[0]?.id).toBe('grimoire')
    // Unloading waits for the retraction: a reload must not race the next
    // instance into a duplicate id, and must not leave the roster empty.
    await host.close()
    expect(retracted).toEqual(['grimoire'])
  })

  it('declares nothing in a composition that has no registry', async () => {
    const host = await start({ trusted: [] })
    expect(host.logs.some((line) => line.message.includes('preset'))).toBe(false)
  })

  it('yields to a declaration this composition already made', async () => {
    const { agentPresets, registered } = recording()
    const declared: RegistryDouble = {
      async list() {
        return [{ id: 'grimoire' }]
      },
      register: (definition) => agentPresets.register(definition),
    }
    const host = await start({ trusted: [], services: { agentPresets: declared } })
    await waitFor(() =>
      host.logs.some((line) => line.message.includes('this composition declares')),
    )
    expect(registered).toHaveLength(0)
  })

  it('reports a duplicate that arrives after it, without failing the plugin', async () => {
    const agentPresets: RegistryDouble = {
      async list() {
        return []
      },
      async register() {
        throw new Error('Duplicate agent preset: grimoire')
      },
    }
    const host = await start({ trusted: [], services: { agentPresets } })
    await waitFor(() => host.logs.some((line) => line.message.includes('was not registered')))
    expect(
      host.logs.some((line) => line.message.includes('Duplicate agent preset: grimoire')),
    ).toBe(true)
    expect(host.logs.some((line) => line.level === 'error')).toBe(false)
  })

  it('identifies an unavailable requested compaction plugin rather than advising a duplicate preset fix', async () => {
    const agentPresets: RegistryDouble = {
      async list() {
        return []
      },
      async register() {
        throw new Error('Failed to resolve plugin')
      },
    }
    const host = await start({
      trusted: [],
      preset: { modifyMemory: {} },
      services: { agentPresets },
    })
    await waitFor(() => host.logs.some((line) => line.level === 'error'))
    const problem = host.logs.find((line) => line.level === 'error')?.message
    expect(problem).toContain('Failed to resolve plugin')
    expect(problem).toContain('dsh-modify-memory')
    expect(problem).not.toContain('preset.enabled: false')
  })

  it('reports a retraction that fails instead of rejecting the unload', async () => {
    const agentPresets: RegistryDouble = {
      async list() {
        return []
      },
      async register() {
        return async () => {
          throw new Error('registry already gone')
        }
      },
    }
    const host = await start({ trusted: [], services: { agentPresets } })
    // The unload must settle even though the retraction rejects, and the report
    // must name the retraction rather than fail the plugin's disposal.
    await host.close()
    expect(host.logs.some((line) => line.message.includes('was not retracted'))).toBe(true)
  })

  it('registers nothing when the declaration is turned off', async () => {
    const { agentPresets, registered } = recording()
    const host = await start({
      trusted: [],
      preset: { enabled: false },
      services: { agentPresets },
    })
    expect(registered).toHaveLength(0)
    expect(host.logs.some((line) => line.message.includes('preset'))).toBe(false)
  })
})
