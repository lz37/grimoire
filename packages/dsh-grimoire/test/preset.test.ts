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
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { afterEach, describe, expect, it } from 'vitest'
import { waitFor } from 'sigil/testing'
import { DEFAULT_PRESET_CONFIG, grimoirePreset } from '#src/host/preset'
import { startPlugin, type PluginHost } from './support/plugin.js'

/** Registry double: records declarations and their retraction. */
interface RegistryDouble {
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
      async register(definition) {
        registered.push(definition)
        return async () => {
          retracted.push(definition.id)
        }
      },
    },
  }
}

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

  it('replaces the local execution surface instead of adding to it', () => {
    const names = grimoirePreset(DEFAULT_PRESET_CONFIG).plugins.map((row) => row.name)
    for (const local of [
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-jobs',
    ]) {
      expect(names).not.toContain(local)
    }
  })

  it('keeps only the required rows when the optional groups are off', () => {
    const lean = grimoirePreset({ ...DEFAULT_PRESET_CONFIG, groups: false }).plugins
    expect(lean.some((row) => row.group === true)).toBe(false)
    expect(lean.map((row) => row.name)).toContain('dsh-grimoire/mode')
  })
})

describe('registration', () => {
  it('registers once where a registry exists and retracts on unload', async () => {
    const { agentPresets, registered, retracted } = recording()
    const host = await start({ trusted: [], services: { agentPresets } })
    await waitFor(() => registered.length === 1)
    expect(registered[0]?.id).toBe('grimoire')
    await host.close()
    await waitFor(() => retracted.length === 1)
    expect(retracted).toEqual(['grimoire'])
  })

  it('declares nothing in a composition that has no registry', async () => {
    const host = await start({ trusted: [] })
    expect(host.logs.some((line) => line.message.includes('preset'))).toBe(false)
  })

  it('leaves a composition declaration in charge of a duplicate id', async () => {
    const agentPresets: RegistryDouble = {
      async register() {
        throw new Error('Duplicate agent preset: grimoire')
      },
    }
    const host = await start({ trusted: [], services: { agentPresets } })
    await waitFor(() => host.logs.some((line) => line.message.includes('was not registered')))
    expect(
      host.logs.some((line) => line.message.includes('Duplicate agent preset: grimoire')),
    ).toBe(true)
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
