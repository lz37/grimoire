/**
 * The grimoire preset's tool and prompt plane.
 *
 * This plugin is mounted as a child of the grimoire preset. It installs the
 * remote surface only into Agents whose durable session header belongs to that
 * preset, and it never owns the hub, the registry, the runtime, or storage. The
 * standard preset has no mode row and therefore keeps every local tool.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTools } from 'arcanist'
import { toDshTool } from '#src/adapter/tool'
import { RemoteToolInstaller, type AgentToolTarget } from '#src/tools/install'
import { MASKED_TOOL_NAMES } from '#src/mode/policy'
import { registerWorkflowSection } from '#src/mode/prompt'

export const name = 'dsh-grimoire-mode'
export const inject = ['grimoireHost', 'agents', 'tools']

export interface ModeConfig {
  /**
   * Session header value this plugin installs for. Omit for a dedicated
   * single-mode deployment; `*` installs for every Agent.
   */
  readonly preset?: string
}

export function apply(ctx: Context, config: ModeConfig = {}): void {
  const host = ctx.grimoireHost
  const log = ctx.logger(name)

  const definitions = createTools().map((spec) =>
    toDshTool(
      spec,
      (call) => host.contextFor(call),
      (message) => log.debug(message),
    ),
  )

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
      get: (toolName) => ctx.tools.get(toolName, agent),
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

  ctx.on('agent/created', ({ agent }) => {
    // Creation fails with this preset: an Agent that belongs to grimoire must
    // not run with the local read/shell instead of the remote surface.
    install(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    installer.remove(String(agent.id))
    release(agent)
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) {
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
    return () => {
      void installer.dispose()
      for (const agentId of claimed) host.releaseModeAgent(agentId)
      claimed.clear()
    }
  })
}
