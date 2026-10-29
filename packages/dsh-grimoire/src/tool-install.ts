/**
 * Installing the remote tool surface into every live Agent scope.
 *
 * dsh resolves tools per Agent scope: a registration made through `agent.ctx`
 * lives in that agent's layer and shadows the host's global tool, while a
 * restriction made there masks inherited tools for that agent alone. This module
 * owns exactly that pair of effects for the remote surface — the global tool
 * layer keeps every other tool exactly as it was, `res` stays where the plugin
 * registered it, and nothing here registers a file or shell tool outside an
 * agent scope, so a process with no agents can never end up with a
 * half-installed remote surface.
 *
 * Fail-closed is the ordering rule, not a catch block's ambition: every
 * inherited name this installer shadows is denied FIRST and the remote
 * definitions are registered SECOND.
 *
 * - restrict fails: nothing was registered, and the caller sees the failure;
 * - restrict succeeds, a registration fails: the attempt is rolled back to the
 *   denial, so the agent has NO read/bash/pwsh at all, never the local ones;
 * - everything succeeds: resolution returns the remote definitions.
 *
 * The one state this module refuses to produce is "remote installation was
 * attempted and a local read, shell, or search is still reachable".
 *
 * Every effect is tracked per agent, so `agent/disposed` and plugin unload revoke
 * exactly what was installed, in reverse order. Installation is idempotent by
 * agent id and by tool name: `agent/created` and the backfill that runs beside
 * it may both name the same agent, and only one registration per name may exist.
 *
 * The same lifetime carries the agent's background work: its factory runs once a
 * complete surface is registered, `agent/disposed` cancels it at once, and plugin
 * unload waits for it to settle. It never exists for an agent whose tools are not
 * installed, so a background notice cannot outlive the surface that produced it.
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { describeError } from '#src/errors'

/** The tool-registry face one agent scope exposes to the installer. */
export interface AgentToolScope {
  /** What this scope resolves for a name: its own layer plus inherited tools. */
  get(name: string): ToolDefinition | undefined
  /** Register in this agent's own layer; returns the exact disposer. */
  register(definition: ToolDefinition): () => void
  /** Mask inherited tools for this agent only; returns the exact disposer. */
  restrict(filter: { readonly deny: readonly string[] }): () => void
}

/** Background work one agent installation owns and cancels with it. */
export interface AgentBackgroundWork {
  /**
   * Stop everything this installation started and wait until it settled.
   * @returns a promise that resolves after the owned work is quiescent.
   */
  dispose(): Promise<void>
}

/** One agent as the installer needs it: a stable id and its scoped registry. */
export interface AgentToolTarget {
  /** Agent identity, used only to make installation idempotent. */
  readonly id: string
  /** Registry view and layer for that agent. */
  readonly tools: AgentToolScope
  /**
   * Append one message to this agent's conversation.
   *
   * The installer never produces model-facing output itself; this exists so a
   * background result can be delivered to the agent that caused it and to no
   * other.
   */
  readonly inject?: (message: UserMessage) => void
}

/** What the installer needs from its owner. */
export interface RemoteToolInstallerOptions {
  /** Receives one line per scope change; never model-facing. */
  readonly log: Logger
  /** The definitions every scope registers; one set, no per-agent copies. */
  readonly definitions: readonly ToolDefinition[]
  /**
   * Create the background work that belongs to one agent's installation.
   *
   * Called once per successful installation, after the definitions are
   * registered, and disposed exactly when that installation is revoked. A
   * plugin without background work omits it.
   */
  readonly createBackground?: (agent: AgentToolTarget) => AgentBackgroundWork | undefined
}

/** One agent's installation state, kept so partial failures stay revocable. */
interface Installation {
  /** Disposers for the inherited-name mask; at most one. */
  readonly denials: Array<() => void>
  /** Disposers for this scope's own registrations, in registration order. */
  readonly registrations: Array<() => void>
  /** Names the mask covers, once the ordering decision was made. */
  masked: readonly string[]
  /** Whether the deny-or-register decision was already made for this scope. */
  decided: boolean
  /** Names this scope's own layer already holds. */
  readonly registered: Set<string>
  /** Background work owned by this installation, once it was created. */
  background?: AgentBackgroundWork
}

/** Per-agent installation of the remote tool surface. */
export class RemoteToolInstaller {
  readonly #log: Logger
  readonly #definitions: readonly ToolDefinition[]
  readonly #names: readonly string[]
  readonly #createBackground: RemoteToolInstallerOptions['createBackground']
  readonly #installations = new Map<string, Installation>()
  /** Background cancellations that have not settled yet; awaited on unload. */
  readonly #disposals: Array<Promise<void>> = []
  #disposed = false

  constructor(options: RemoteToolInstallerOptions) {
    this.#log = options.log
    this.#definitions = options.definitions
    this.#names = options.definitions.map((definition) => definition.name)
    this.#createBackground = options.createBackground
  }

  /**
   * Install the remote surface into one agent scope.
   *
   * @param agent - the agent and its scoped registry.
   * @returns true when this call registered anything, false when everything was
   *   already installed or the installer is disposed.
   * @throws whatever the registry threw; the scope is left with no remote tool
   *   and the inherited ones still masked.
   */
  install(agent: AgentToolTarget): boolean {
    if (this.#disposed) return false
    const existing = this.#installations.get(agent.id)
    if (existing !== undefined && existing.registered.size === this.#names.length) return false
    const installation =
      existing ??
      ({
        denials: [],
        registrations: [],
        masked: [],
        decided: false,
        registered: new Set<string>(),
      } satisfies Installation)
    if (existing === undefined) this.#installations.set(agent.id, installation)
    if (!installation.decided) {
      // Deny first: from here on, a failure can only leave the agent with no
      // shell and no read, never with the inherited local ones.
      const masked = this.#names.filter((name) => agent.tools.get(name) !== undefined)
      if (masked.length > 0) installation.denials.push(agent.tools.restrict({ deny: masked }))
      installation.masked = masked
      installation.decided = true
    }
    let added = 0
    try {
      for (const definition of this.#definitions) {
        if (installation.registered.has(definition.name)) continue
        installation.registrations.push(agent.tools.register(definition))
        installation.registered.add(definition.name)
        added += 1
      }
      // Background work comes with a complete surface: if a registration above
      // threw, the scope is rolled back and this is never created. A factory that
      // throws is an install failure too, and the same rollback applies.
      if (installation.background === undefined && this.#createBackground !== undefined) {
        installation.background = this.#createBackground(agent)
      }
    } catch (error) {
      // Roll the attempt back to the denial: a surface that cannot be installed
      // in full must not stay half remote and half missing without saying so.
      this.#revokeRegistrations(installation, agent.id)
      throw error
    }
    this.#log.info(
      `sigil: agent ${agent.id} uses remote tools (${this.#names.join(', ')}); ${
        installation.masked.length > 0
          ? `the inherited ${installation.masked.join(', ')} are masked`
          : 'no inherited tool needed masking'
      }`,
    )
    return added > 0
  }

  /**
   * Revoke one agent's installation, or just its leftover restriction.
   * @param id - agent identity.
   * @returns whether anything was installed for that agent.
   */
  remove(id: string): boolean {
    const installation = this.#installations.get(id)
    if (installation === undefined) return false
    this.#installations.delete(id)
    this.#revokeRegistrations(installation, id)
    for (const dispose of installation.denials.splice(0).toReversed()) {
      // One failing revocation must not strand the other agents' effects: the
      // registry's own unload already contains listener failures the same way.
      try {
        dispose()
      } catch (error) {
        this.#log.warn(`sigil: revoking agent ${id}'s mask failed: ${describeError(error)}`)
      }
    }
    // Cancel the agent's background work only after its tools are gone, so
    // nothing it caused can schedule new work for an agent that no longer
    // resolves them.
    if (installation.background !== undefined) {
      this.#stopBackground(installation.background, id)
    }
    this.#log.info(`sigil: agent ${id} no longer uses remote tools`)
    return true
  }

  /**
   * Cancel one installation's background work and track its settle.
   *
   * The disposal event is synchronous, so cancellation happens now and the
   * settle is awaited at plugin unload. Storing the caught promise is also what
   * keeps a failed teardown from becoming an unhandled rejection.
   */
  #stopBackground(work: AgentBackgroundWork, id: string): void {
    this.#disposals.push(
      work.dispose().catch((error: unknown) => {
        this.#log.warn(
          `sigil: agent ${id} background work did not stop cleanly: ${describeError(error)}`,
        )
      }),
    )
  }

  /**
   * Revoke every installation and wait for their background work to settle.
   *
   * Safe to call more than once; a second call only awaits what is still
   * outstanding.
   */
  async dispose(): Promise<void> {
    if (!this.#disposed) {
      this.#disposed = true
      // Deleting the entry the iterator is on is safe; nothing is re-inserted.
      for (const id of this.#installations.keys()) this.remove(id)
    }
    await Promise.allSettled(this.#disposals.splice(0))
  }

  /** Revoke this scope's own registrations, keeping the inherited-name denial. */
  #revokeRegistrations(installation: Installation, id: string): void {
    for (const dispose of installation.registrations.splice(0).toReversed()) {
      try {
        dispose()
      } catch (error) {
        this.#log.warn(`sigil: revoking agent ${id}'s remote tool failed: ${describeError(error)}`)
      }
    }
    installation.registered.clear()
  }
}
