import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CallContext, ToolContext, ToolSpec } from 'arcanist'

import type { SigilToolErrorBoundary } from '#dsh-grimoire/tools/harness'

/**
 * Cordis service name; unique in one dsh process.
 *
 * The one service the host plane publishes to the agent plane.
 */
export const GRIMOIRE_HOST = 'grimoireHost' as const

/**
 * Process-local host surface.
 *
 * A preset child is mounted in its own Cordis realm, so a root service is not
 * guaranteed to be visible there. The host owns exactly one instance per dsh
 * process, and this shared slot is how the preset-scoped mode reaches it.
 */
const HOST_SLOT = Symbol.for('dsh-grimoire.host')
const READY_SLOT = Symbol.for('dsh-grimoire.host-ready')

interface HostGlobal {
  [HOST_SLOT]?: GrimoireHost
  [READY_SLOT]?: Set<(host: GrimoireHost) => void>
}

const processState: typeof globalThis & HostGlobal = globalThis

/** Publish the host surface for every copy of the preset-scoped module. */
export function setGrimoireHost(host: GrimoireHost): void {
  processState[HOST_SLOT] = host
  const ready = processState[READY_SLOT]
  if (ready === undefined) return
  for (const listener of ready) listener(host)
  ready.clear()
}

/** The host surface, when the host row has already applied. */
export function getGrimoireHost(): GrimoireHost | undefined {
  return processState[HOST_SLOT]
}

/** Run once the host surface exists; runs immediately when it already does. */
export function onGrimoireHost(listener: (host: GrimoireHost) => void): () => void {
  const current = getGrimoireHost()
  if (current !== undefined) {
    listener(current)
    return () => {}
  }
  const ready = (processState[READY_SLOT] ??= new Set())
  ready.add(listener)
  return () => ready.delete(listener)
}

/**
 * The host plane surface a preset-scoped mode plugin consumes.
 *
 * The host owns the hub, the runtime, storage, and the Agent lifetime facts.
 */
export interface GrimoireHost {
  /** Build one call's complete arcanist context. */
  contextFor(call: CallContext): ToolContext
  /** The arcanist contract tools; the mode plane adds the subagent wrapper. */
  readonly toolSpecs: readonly ToolSpec[]
  /** The host's startup decision, shared by every Agent and its workflow. */
  readonly codeModeEnabled: boolean
  /** Decided by the host before mounting a mode, never by tool arguments. */
  supportsPresentation(): boolean
  isRoot(agentId: string): boolean
  memoryRole(agentId: string): 'off' | 'reader' | 'writer'
  /**
   * The `subagent` replacement every mode Agent scope registers.
   *
   * It is one process-wide definition: the call's own `exec.agent` is the
   * parent, so the mode plane needs no per-Agent closure.
   */
  readonly subagentTools: readonly ToolDefinition[]
  /** The process-wide dsh failure boundary. */
  readonly errorBoundary: SigilToolErrorBoundary
  /** Record that one Agent was installed by the mode plane. */
  claimModeAgent(agent: Agent): () => void
  /** Whether one Agent belongs to the mode plane and may receive its notices. */
  isModeAgent(agentId: string): boolean
  /** Live Agents on the host carrier, for preset-scoped backfill. */
  listAgents(): readonly Agent[]
  /** Observe Agent creation on the carrier context the mode plane cannot. */
  onAgentCreated(listener: (agent: Agent) => void): () => void
  /** Remove old mode effects before installing any new ones on a rebound Agent. */
  onAgentPresetChanged(hooks: { leave(agent: Agent): void; enter(agent: Agent): void }): () => void
  /** Observe Agent disposal on the carrier context the mode plane cannot. */
  onAgentDisposed(listener: (agent: Agent) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    grimoireHost: GrimoireHost
  }
}
