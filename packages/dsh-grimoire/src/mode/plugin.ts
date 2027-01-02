import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { CONTRACTS, isMemoryAdapter, memoryVisible } from 'arcanist'

import { toDshTool } from '#dsh-grimoire/adapter/tool'
import { getGrimoireHost, onGrimoireHost } from '#dsh-grimoire/contract'
import { MASKED_TOOL_NAMES } from '#dsh-grimoire/mode/policy'
import { buildWorkflowSection, registerWorkflowSection } from '#dsh-grimoire/mode/prompt'
import { RemoteToolInstaller } from '#dsh-grimoire/tools/install'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { MemoryRole, ToolContract } from 'arcanist'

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
   * Preset id for a preset-scoped mount with its own native registry. Omit or
   * use `*` for a dedicated deployment that applies Grimoire to every Agent.
   */
  readonly preset?: string
}

/**
 * The grimoire preset's tool and prompt plane.
 *
 * This plugin is mounted as a child of the grimoire preset. It installs the
 * remote surface only into Agents composed under that preset, and it never
 * owns the hub, the runtime, or storage. Standard has no mode row and keeps
 * its local tools.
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
      register: (definition) => agent.ctx.tools.register(definition),
      restrict: (filter) => agent.ctx.tools.restrict(filter),
    },
    inject: agent.inject.bind(agent),
  }
}

function applyWithHost(ctx: Context, config: ModeConfig, host: GrimoireHost): void {
  const log = ctx.logger(name)

  const definitions: ToolDefinition[] = []
  const availableContracts: ToolContract[] = []
  const maskedNames: string[] = [...MASKED_TOOL_NAMES]
  for (const contract of CONTRACTS) {
    if (
      (!host.codeModeEnabled && contract.adapter === 'code_mode.run') ||
      isMemoryAdapter(contract.adapter)
    )
      maskedNames.push(contract.name)
    if (contract.adapter.startsWith('subagent.')) availableContracts.push(contract)
  }
  for (const spec of host.toolSpecs) {
    const contract = spec.contract
    if (contract === undefined || (!host.codeModeEnabled && contract.adapter === 'code_mode.run'))
      continue
    availableContracts.push(contract)
    definitions.push(
      toDshTool(
        spec,
        (call) => host.contextFor(call),
        (message) => log.debug(message),
      ),
    )
  }
  definitions.push(...host.subagentTools)
  function surface(role: MemoryRole, child = false) {
    const contracts = availableContracts.filter(
      ({ adapter }) =>
        memoryVisible(role, adapter) &&
        (adapter !== 'fs.present' || (!child && host.supportsPresentation())),
    )
    const names = new Set(contracts.map((contract) => contract.name))
    const visible = definitions.filter((definition) => names.has(definition.name))
    const workflow = buildWorkflowSection(visible, contracts)
    const installer = new RemoteToolInstaller({
      log,
      errorBoundary: host.errorBoundary,
      definitions: visible,
      maskedNames: child ? [...maskedNames, 'ask_user_question', 'ask_user'] : maskedNames,
    })
    return { workflow, installer }
  }
  const surfaces = {
    off: surface('off'),
    reader: surface('reader', true),
    writer: surface('writer'),
    child: surface('off', true),
  }

  const claimed = new Map<Agent, () => void>()
  const claim = (agent: Agent, disposePrompt: () => void): void => {
    const release = host.claimModeAgent(agent)
    claimed.set(agent, () => {
      disposePrompt()
      release()
    })
  }
  const remove = (agent: Agent): void => {
    const release = claimed.get(agent)
    if (!release) return
    claimed.delete(agent)
    for (const { installer } of Object.values(surfaces)) installer.remove(String(agent.id))
    release()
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
    // change. A conflicting root in this same scope must abort creation.
    if (standalone && !nativeAgents.has(agent)) {
      agent.ctx.tools.setRoot(new NativeToolRegistry())
      nativeAgents.add(agent)
    }
    try {
      const role = host.memoryRole(id)
      const { installer, workflow } = surfaces[role === 'off' && !host.isRoot(id) ? 'child' : role]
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
        // This Agent already exists; a conflicting root prevents backfill.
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
      for (const release of claimed.values()) release()
      claimed.clear()
    }
  })
}
