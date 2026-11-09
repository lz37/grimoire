/**
 * The one service the host plane publishes to the agent plane.
 *
 * The host owns the hub, the runtime, storage, and the Agent lifetime facts.
 * The mode plugin owns only what a grimoire-preset Agent may call, so it asks
 * the host for one call's context and the process-wide failure boundary.
 */
import type { CallContext, ToolContext } from 'arcanist'
import type { SigilToolErrorBoundary } from '#src/tools/harness'

/** Cordis service name; unique in one dsh process. */
export const GRIMOIRE_HOST = 'grimoireHost' as const

/** The host plane surface a preset-scoped mode plugin consumes. */
export interface GrimoireHost {
  /** Build one call's complete arcanist context. */
  contextFor(call: CallContext): ToolContext
  /** The process-wide dsh failure boundary. */
  readonly errorBoundary: SigilToolErrorBoundary
  /** Record that one Agent was installed by the mode plane. */
  claimModeAgent(agentId: string): void
  /** Forget one Agent when its mode installation ends. */
  releaseModeAgent(agentId: string): void
  /** Whether one Agent belongs to the mode plane and may receive its notices. */
  isModeAgent(agentId: string): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    grimoireHost: GrimoireHost
  }
}
