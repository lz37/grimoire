import { createTools } from 'arcanist'

import { toDshTool } from '#dsh-grimoire/adapter/tool'
import { getGrimoireHost, onGrimoireHost } from '#dsh-grimoire/contract'
import { MASKED_TOOL_NAMES } from '#dsh-grimoire/mode/policy'
import { registerWorkflowSection } from '#dsh-grimoire/mode/prompt'
import { RemoteToolInstaller } from '#dsh-grimoire/tools/install'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

import type { GrimoireHost } from '#dsh-grimoire/contract'
import type { AgentToolTarget } from '#dsh-grimoire/tools/install'

export const name = 'dsh-grimoire-mode'

export interface ModeConfig {
  /**
   * Session header value this plugin installs for. Omit for a dedicated
   * single-mode deployment; `*` installs for every Agent.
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
  let off = (): void => {}
  off = onGrimoireHost((ready) => {
    off()
    if (!disposed) applyWithHost(ctx, config, ready)
  })
  ctx.effect(() => () => {
    disposed = true
    off()
  })
}

function applyWithHost(ctx: Context, config: ModeConfig, host: GrimoireHost): void {
  const log = ctx.logger(name)

  const definitions = [
    ...createTools().map((spec) =>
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

  const installer = new RemoteToolInstaller({
    log,
    errorBoundary: host.errorBoundary,
    definitions,
    maskedNames: MASKED_TOOL_NAMES,
  })

  const claimed = new Set<string>()
  const claim = (agent: Agent): void => {
    claimed.add(String(agent.id))
    host.claimModeAgent(String(agent.id))
  }
  const release = (agent: Agent): void => {
    claimed.delete(String(agent.id))
    host.releaseModeAgent(String(agent.id))
  }

  const belongs = (agent: Agent): boolean =>
    config.preset === undefined ||
    config.preset === '*' ||
    agent.session.header.agentPreset === config.preset

  const target = (agent: Agent): AgentToolTarget => ({
    id: String(agent.id),
    tools: {
      get: (toolName) => agent.ctx.tools.get(toolName),
      register: (definition) => agent.ctx.tools.register(definition),
      restrict: (filter) => agent.ctx.tools.restrict(filter),
      presentAs: (mode) => agent.ctx.tools.presentAs?.(mode),
    },
    inject: agent.inject.bind(agent),
  })

  const install = (agent: Agent): void => {
    if (!belongs(agent)) return
    registerWorkflowSection(agent.ctx, (message) => log.warn(message))
    installer.install(target(agent))
    claim(agent)
  }

  const offCreated = host.onAgentCreated((agent) => {
    try {
      install(agent)
    } catch (error) {
      // A live Agent cannot fail closed by aborting creation; the installer's
      // deny state is the closed surface.
      log.error(`mode: cannot install agent ${String(agent.id)}: ${String(error)}`)
    }
  })
  const offDisposed = host.onAgentDisposed((agent) => {
    installer.remove(String(agent.id))
    release(agent)
  })

  const scan = (): void => {
    for (const agent of host.listAgents()) {
      if (!belongs(agent)) continue
      try {
        // An older retained preset generation already installed this Agent's
        // surface; a new generation must not register a duplicate over it.
        if (target(agent).tools.get('node') !== undefined) {
          claim(agent)
          continue
        }
        install(agent)
      } catch (error) {
        // A live Agent cannot fail closed by aborting creation; the installer's
        // deny state is the closed surface.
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
      offDisposed()
      void installer.dispose()
      for (const agentId of claimed) host.releaseModeAgent(agentId)
      claimed.clear()
    }
  })
}
