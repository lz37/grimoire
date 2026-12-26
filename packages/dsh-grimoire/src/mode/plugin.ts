import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { CONTRACTS } from 'arcanist'

import { toDshTool } from '#dsh-grimoire/adapter/tool'
import { getGrimoireHost, onGrimoireHost } from '#dsh-grimoire/contract'
import { MASKED_TOOL_NAMES } from '#dsh-grimoire/mode/policy'
import { buildWorkflowSection, registerWorkflowSection } from '#dsh-grimoire/mode/prompt'
import { RemoteToolInstaller } from '#dsh-grimoire/tools/install'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

import type { GrimoireHost } from '#dsh-grimoire/contract'
import type { AgentToolTarget } from '#dsh-grimoire/tools/install'

export const name = 'dsh-grimoire-mode'

// Standalone Agents own their native selection beyond a mode module reload.
const NATIVE_AGENTS = Symbol.for('dsh-grimoire.standalone-native-agents')
const processState: typeof globalThis & { [NATIVE_AGENTS]?: WeakSet<Agent> } = globalThis
const nativeAgents = (processState[NATIVE_AGENTS] ??= new WeakSet<Agent>())
const noop = (): void => {}

export interface ModeConfig {
  /**
   * Preset id for a preset-scoped mount with its own native executor. Omit or
   * use `*` for a dedicated deployment that applies Grimoire to every Agent.
   */
  readonly preset?: string
}

/**
 * The grimoire preset's tool and prompt plane.
 *
 * This plugin is mounted as a child of the grimoire preset. It installs the
 * remote surface only into Agents whose durable session header belongs to that
 * preset, and it never owns the hub, the registry, the runtime, or storage. The
 * standard preset has no mode row and therefore keeps every local tool.
 */
export function apply(ctx: Context, config: ModeConfig = {}): void {
  const current = getGrimoireHost()
  if (current !== undefined) {
    applyWithHost(ctx, config, current)
    return
  }
  let disposed = false
  let off = noop
  off = onGrimoireHost((ready) => {
    off()
    if (!disposed) applyWithHost(ctx, config, ready)
  })
  ctx.effect(() => () => {
    disposed = true
    off()
  })
}

function agentToolTarget(agent: Agent): AgentToolTarget {
  return {
    id: String(agent.id),
    tools: {
      get: (toolName) => agent.ctx.tools.get(toolName, agent),
      register: (definition) => agent.ctx.tools.register(definition),
      restrict: (filter) => agent.ctx.tools.restrict(filter),
    },
    inject: agent.inject.bind(agent),
  }
}

function applyWithHost(ctx: Context, config: ModeConfig, host: GrimoireHost): void {
  const log = ctx.logger(name)

  const definitions = [
    ...host.toolSpecs.map((spec) =>
      toDshTool(
        spec,
        (call) => host.contextFor(call),
        (message) => log.debug(message),
      ),
    ),
    // The built-in `subagent` is masked by the policy table; this is the one
    // definition that takes its name in every mode Agent scope.
    host.subagentTool,
  ]

  const memoryNames = CONTRACTS.filter(({ adapter }) => adapter.startsWith('memory.')).map(
    (contract) => contract.name,
  )
  function surface(role: ReturnType<GrimoireHost['memoryRole']>) {
    const contracts = CONTRACTS.filter(
      ({ adapter }) =>
        !adapter.startsWith('memory.') ||
        role === 'writer' ||
        (role === 'reader' && adapter === 'memory.recall'),
    )
    const names = new Set(contracts.map((contract) => contract.name))
    const visible = definitions.filter((definition) => names.has(definition.name))
    const workflow = buildWorkflowSection(visible, contracts)
    const installer = new RemoteToolInstaller({
      log,
      errorBoundary: host.errorBoundary,
      definitions: visible,
      maskedNames: [...MASKED_TOOL_NAMES, ...memoryNames],
    })
    return { workflow, installer }
  }
  const surfaces = { off: surface('off'), reader: surface('reader'), writer: surface('writer') }

  const claimed = new Map<string, () => void>()
  const claim = (agent: Agent, disposePrompt: () => void): void => {
    claimed.set(String(agent.id), disposePrompt)
    host.claimModeAgent(String(agent.id))
  }
  const remove = (agent: Agent): void => {
    const id = String(agent.id)
    for (const { installer } of Object.values(surfaces)) installer.remove(id)
    claimed.get(id)?.()
    if (claimed.delete(id)) host.releaseModeAgent(id)
  }

  const standalone = config.preset === undefined || config.preset === '*'
  const belongs = (agent: Agent): boolean =>
    standalone ||
    (agent.ctx.get('agentPresets')?.composedPreset(agent.ctx) ??
      agent.session.header.agentPreset) === config.preset

  const install = (agent: Agent): void => {
    const id = String(agent.id)
    if (!belongs(agent) || host.isModeAgent(id)) return
    // A standalone mount can inherit deployment-wide PTC. Select native in
    // the Agent itself so neither the surrounding preset nor sibling Agents
    // change. A conflicting executor in this same scope must abort creation.
    if (standalone && !nativeAgents.has(agent)) {
      agent.ctx.tools.setExecutor(new NativeToolExecutor(agent.ctx))
      nativeAgents.add(agent)
    }
    try {
      const { installer, workflow } = surfaces[host.memoryRole(id)]
      installer.install(agentToolTarget(agent))
      claim(
        agent,
        registerWorkflowSection(agent.ctx, (message) => log.warn(message), workflow),
      )
    } catch (error) {
      // The installer retains its denials when remote registration fails.
      log.error(`mode: cannot install agent ${String(agent.id)}: ${String(error)}`)
    }
  }

  const offCreated = host.onAgentCreated(install)
  const offPresetChanged = standalone
    ? undefined
    : host.onAgentPresetChanged({
        leave(agent) {
          if (!belongs(agent)) remove(agent)
        },
        enter: install,
      })
  const offDisposed = host.onAgentDisposed(remove)

  const scan = (): void => {
    for (const agent of host.listAgents()) {
      try {
        install(agent)
      } catch (error) {
        // This Agent already exists; an incompatible executor prevents backfill.
        log.error(`mode: cannot backfill agent ${String(agent.id)}: ${String(error)}`)
      }
    }
  }

  ctx.effect(() => {
    scan()
    // A preset child can be mounted during Agent creation, before the durable
    // session header is observable. A short bounded rescan covers that window.
    const timers = [0, 50, 250, 1000].map((delay) =>
      setTimeout(() => {
        try {
          scan()
        } catch (error) {
          log.error(`mode: rescan failed: ${String(error)}`)
        }
      }, delay),
    )
    return () => {
      for (const timer of timers) clearTimeout(timer)
      offCreated()
      offPresetChanged?.()
      offDisposed()
      for (const { installer } of Object.values(surfaces)) void installer.dispose(standalone)
      for (const [agentId, disposePrompt] of claimed) {
        disposePrompt()
        host.releaseModeAgent(agentId)
      }
      claimed.clear()
    }
  })
}
