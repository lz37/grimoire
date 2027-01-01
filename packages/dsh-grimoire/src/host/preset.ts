import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'

/** The preset id every deployment uses unless it renames one. */
export const GRIMOIRE_PRESET_ID = 'grimoire'

/** How one deployment overrides the bundled declaration. */
export interface PresetConfig {
  /**
   * Register the declaration whenever the composition has an Agent preset
   * registry.
   *
   * On by default: the preset is this plugin's reason to exist. A profile that
   * declares the preset itself, or that only ever runs `standard`, turns this off
   * so no second composition is mounted and nothing competes for the id.
   */
  readonly enabled: boolean
  /**
   * Preset identity. Must match the row that mounts this plugin; the mode child
   * is declared with the same value, so its membership filter cannot drift.
   */
  readonly id: string
  /** Display name in the session picker. */
  readonly name: string
  /** One-line description in the session picker. */
  readonly description: string
  /** Sort position among presets. */
  readonly order: number
  /**
   * Include the compaction and delegation groups.
   *
   * On by default. Off leaves the smallest usable session — persona,
   * instructions, time context, and the mode plane — for a deployment that
   * supplies its own context management.
   */
  readonly groups: boolean
  /** Select one independently installed compression backend without changing delegation. */
  readonly modifyMemory?: Record<string, unknown>
}

/** The values a deployment gets when it writes no `preset` section. */
export const DEFAULT_PRESET_CONFIG: PresetConfig = {
  enabled: true,
  id: GRIMOIRE_PRESET_ID,
  name: 'Grimoire',
  description: 'Remote nodes through weaved',
  order: 5,
  groups: true,
}

/**
 * The one child list, as `@deepseek-ai/dsh-agent-preset` would receive it.
 *
 * The grimoire preset declaration, shipped with the plugin.
 *
 * A preset is a child plugin list, nothing else: `@deepseek-ai/dsh-agent-preset`
 * is a thirty-line row whose whole body is `registry.register(config)`. Declaring
 * it here means a deployment writes one row for the host plugin instead of
 * copying this list into YAML, and the two rows that are easiest to get wrong —
 * the cleared instruction candidates and the mode row's preset id — cannot drift
 * from the plugin that implements them.
 *
 * The declaration composes only what a remote session needs: the persona, the
 * instruction chain, the time context, the native tool registry, the mode plane,
 * and dsh's own todo, web, ask-user, compaction, and delegation rows. It has no
 * `tool-bash`, `tool-fs`, `tool-fs-search`, or `tool-jobs` row: the whole point
 * of this preset is that the local execution surface is replaced, not augmented.
 */
export function grimoirePreset(config: PresetConfig): PresetDefinition {
  const id = config.id
  if (config.modifyMemory && !config.groups)
    throw new Error('preset.modifyMemory requires preset.groups')
  return {
    id,
    name: config.name,
    description: config.description,
    order: config.order,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: 'You are a coding agent powered by the {{model}} model.' },
      },
      {
        // The host project chain is cleared: a remote session reads the node's
        // rules through the pushed workspace context, not through whatever rules
        // happen to sit next to the dsh host. The user-global chain stays.
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: {
          maxBytes: 65536,
          instructionFileCandidates: [],
          localInstructionFileCandidates: [],
        },
      },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native' },
      {
        id: 'grimoire-mode',
        name: 'dsh-grimoire/mode',
        config: { preset: id },
      },
      {
        id: 'tool-todo',
        name: '@deepseek-ai/dsh-tool-todo',
        config: { allowParallelInProgress: true },
      },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web' },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      ...(config.groups
        ? [
            {
              id: 'compaction',
              name: 'cordis:group',
              group: true,
              isolate: { compaction: true, toolResultPruner: true } as const,
              config: config.modifyMemory
                ? [
                    {
                      id: 'modify-memory',
                      name: 'dsh-modify-memory',
                      config: { ...config.modifyMemory, archive: false },
                    },
                    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
                  ]
                : [
                    {
                      id: 'compaction-basic',
                      name: '@deepseek-ai/dsh-compaction-basic',
                      // Preserve original tail messages rather than quoting them in a checkpoint.
                      config: { retainTail: true },
                    },
                    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
                    {
                      id: 'tool-result-pruner',
                      name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
                    },
                  ],
            },
            {
              id: 'delegation',
              name: 'cordis:group',
              group: true,
              config: [
                { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
                {
                  id: 'tool-subagent',
                  name: '@deepseek-ai/dsh-tool-subagent',
                  // Grimoire replaces the start tool in mode; keep dsh's scoped model discovery.
                  config: { provider: 'spawn', toolName: 'subagent', modelDiscovery: true },
                },
              ],
            },
          ]
        : []),
    ],
  }
}
