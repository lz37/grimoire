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
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { describeError } from './errors.js'

/** The tool-registry face one agent scope exposes to the installer. */
export interface AgentToolScope {
  /** What this scope resolves for a name: its own layer plus inherited tools. */
  get(name: string): ToolDefinition | undefined
  /** Register in this agent's own layer; returns the exact disposer. */
  register(definition: ToolDefinition): () => void
  /** Mask inherited tools for this agent only; returns the exact disposer. */
  restrict(filter: { readonly deny: readonly string[] }): () => void
}

/** One agent as the installer needs it: a stable id and its scoped registry. */
export interface AgentToolTarget {
  /** Agent identity, used only to make installation idempotent. */
  readonly id: string
  /** Registry view and layer for that agent. */
  readonly tools: AgentToolScope
}

/** What the installer needs from its owner. */
export interface RemoteToolInstallerOptions {
  /** Receives one line per scope change; never model-facing. */
  readonly log: Logger
  /** The definitions every scope registers; one set, no per-agent copies. */
  readonly definitions: readonly ToolDefinition[]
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
}

/** Per-agent installation of the remote tool surface. */
export class RemoteToolInstaller {
  readonly #log: Logger
  readonly #definitions: readonly ToolDefinition[]
  readonly #names: readonly string[]
  readonly #installations = new Map<string, Installation>()
  #disposed = false

  constructor(options: RemoteToolInstallerOptions) {
    this.#log = options.log
    this.#definitions = options.definitions
    this.#names = options.definitions.map((definition) => definition.name)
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
    this.#log.info(`sigil: agent ${id} no longer uses remote tools`)
    return true
  }

  /** Revoke every installation, for plugin unload. Safe to call more than once. */
  dispose(): void {
    this.#disposed = true
    // Deleting the entry the iterator is on is safe; nothing is re-inserted.
    for (const id of this.#installations.keys()) this.remove(id)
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
