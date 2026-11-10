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
 * Fail-closed is the ordering rule, not a catch block's ambition: PTC is opted
 * into native presentation and every inherited managed name is masked before
 * any remote definition is registered.
 *
 * - native/mask setup fails: nothing was registered, and prior effects stay in
 *   place so a later backfill cannot silently reopen the surface;
 * - registration fails: Grimoire registrations roll back while every mask and
 *   native presentation remains, never exposing the inherited local tools;
 * - plugin unload: replace masks and Grimoire registrations are released, while
 *   disabled masks/native stay until dsh disposes the Agent scope;
 * - everything succeeds: resolution returns the remote definitions.
 *
 * The one state this module refuses to produce is "remote installation was
 * attempted and a local read, shell, or search is still reachable".
 *
 * Every effect is tracked per agent. `agent/disposed` releases all of them;
 * plugin unload releases only Grimoire's registrations and replace masks so a
 * reload restores remote tools without reopening temporarily disabled built-ins.
 * Installation is idempotent by agent id and by tool name: `agent/created` and
 * the backfill beside it may both name the same agent, and only one registration
 * per name may exist. A retained native presentation makes `run_code` absent,
 * which also lets a new installer skip a duplicate declaration after reload.
 *
 * The same lifetime carries the agent's background work: its factory runs once a
 * complete surface is registered, `agent/disposed` cancels it at once, and plugin
 * unload waits for it to settle. It never exists for an agent whose tools are not
 * installed, so a background notice cannot outlive the surface that produced it.
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SigilToolErrorBoundary } from '#dsh-grimoire/tools/harness'
import { describeError, type SigilLogger } from 'sigil'

/** The tool-registry face one agent scope exposes to the installer. */
export interface AgentToolScope {
  /** What this scope resolves for a name: its own layer plus inherited tools. */
  get(name: string): ToolDefinition | undefined
  /** Register in this agent's own layer; returns the exact disposer. */
  register(definition: ToolDefinition): () => void
  /** Mask inherited tools for this agent only; returns the exact disposer. */
  restrict(filter: { readonly deny: readonly string[] }): () => void
  /** Keep the reserved PTC transport native and outside the generated program. */
  presentAs?(mode: 'native'): () => void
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
  readonly log: SigilLogger
  /** Adapts tool failures and projects their structured details. */
  readonly errorBoundary: SigilToolErrorBoundary
  /** The definitions every scope registers; one set, no per-agent copies. */
  readonly definitions: readonly ToolDefinition[]
  /** Additional dsh built-ins to hide; never an arbitrary-tool allowlist. */
  readonly maskedNames?: readonly string[]
  /**
   * Create the background work that belongs to one agent's installation.
   *
   * Called once per successful installation, after the definitions are
   * registered, and disposed exactly when that installation is revoked. A
   * plugin without background work omits it.
   */
  readonly createBackground?: (agent: AgentToolTarget) => AgentBackgroundWork | undefined
}

/**
 * The immutable surface one installer shares with every scope it installs.
 *
 * The adapted definitions, their names, and the names to mask are one derived
 * set, so they travel as one value instead of being threaded through each
 * installation on every call.
 */
interface RemoteSurface {
  /** Receives one line per scope change; never model-facing. */
  readonly log: SigilLogger
  /** Adapted definitions every scope registers; one set, no per-agent copies. */
  readonly definitions: readonly ToolDefinition[]
  /** Names of `definitions`, in registration order. */
  readonly names: readonly string[]
  /** Inherited names to mask: the definition names plus configured extras. */
  readonly maskNames: readonly string[]
  /** Background factory; absent when this plugin owns no background work. */
  readonly createBackground: RemoteToolInstallerOptions['createBackground']
}

/**
 * One agent's remote installation: its state and the order that state changes in.
 *
 * The object, not its caller, owns the fail-closed order. {@link decide} performs
 * the native presentation and both deny groups before any definition exists;
 * {@link register} adds only the definitions this scope still lacks and then
 * creates the background work, once. Nothing outside can observe a half-installed
 * scope, and the only partial state ever left behind is the deny itself, which is
 * exactly the closed surface.
 *
 * The two deny groups have different lifetimes on purpose. Replace masks cover
 * names this scope registers over, so plugin unload releases them together with
 * the registrations; disabled masks hide built-ins that stay hidden until dsh
 * disposes the Agent scope, as does the native presentation.
 */
class ScopeInstallation {
  readonly #surface: RemoteSurface
  /** Agent identity, used for this scope's lifecycle lines. */
  readonly #id: string
  /** Disposers for replace masks; released on plugin unload. */
  readonly #replacementDenials: Array<() => void> = []
  /** Disposers for disabled masks; retained until Agent disposal. */
  readonly #disabledDenials: Array<() => void> = []
  /** Disposers for this scope's own registrations, in registration order. */
  readonly #registrations: Array<() => void> = []
  /** Names this scope's own layer already holds, so each name registers once. */
  readonly #registered = new Set<string>()
  /** Native PTC opt-out; retained on unload, released with the Agent. */
  #presentation?: () => void
  /**
   * The mask decision, once made: every inherited name this scope hides.
   *
   * `undefined` means the decision has not happened yet, so this one field is
   * both the decision's payload and its "already ordered" mark.
   */
  #masked?: readonly string[]
  /** Background work owned by this installation, once it was created. */
  #background?: AgentBackgroundWork

  /**
   * @param agent - the scope this installation belongs to; only its id is kept,
   *   because every call names the registry it must act on.
   * @param surface - the definitions and mask names one installer shares.
   */
  constructor(agent: AgentToolTarget, surface: RemoteSurface) {
    this.#surface = surface
    this.#id = agent.id
  }

  /** Whether every definition already lives in this scope's own layer. */
  get complete(): boolean {
    return this.#registered.size === this.#surface.names.length
  }

  /**
   * Make this scope's ordering decision, once.
   *
   * @throws when `run_code` is visible but the scope cannot present it natively;
   *   whatever groups were applied before that point stay in place.
   */
  decide(agent: AgentToolTarget): void {
    if (this.#masked !== undefined) return
    // Native first: every later failure leaves PTC disabled for a live Agent.
    // After a hot reload the retained native mode also makes run_code absent.
    if (this.#presentation === undefined && agent.tools.get('run_code') !== undefined) {
      if (agent.tools.presentAs === undefined) {
        throw new Error('sigil: run_code is visible but tools.presentAs is unavailable')
      }
      this.#presentation = agent.tools.presentAs('native')
    }
    // Deny before registering: replace masks are released on plugin unload, while
    // disabled masks remain until dsh disposes the Agent scope itself.
    const masked = this.#surface.maskNames.filter((name) => agent.tools.get(name) !== undefined)
    const replacements = masked.filter((name) => this.#surface.names.includes(name))
    const disabled = masked.filter((name) => !this.#surface.names.includes(name))
    if (replacements.length > 0) {
      this.#replacementDenials.push(agent.tools.restrict({ deny: replacements }))
    }
    if (disabled.length > 0) {
      this.#disabledDenials.push(agent.tools.restrict({ deny: disabled }))
    }
    this.#masked = masked
  }

  /**
   * Register the definitions this scope still lacks, then its background work.
   *
   * @returns how many definitions this call added; zero means the scope already
   *   held every one, which is what makes a second event for one Agent a no-op.
   * @throws whatever the registry or the background factory threw; callers undo
   *   this attempt with {@link revokeRegistrations} and keep the deny.
   */
  register(agent: AgentToolTarget): number {
    let added = 0
    for (const definition of this.#surface.definitions) {
      if (this.#registered.has(definition.name)) continue
      this.#registrations.push(agent.tools.register(definition))
      this.#registered.add(definition.name)
      added += 1
    }
    // Background work comes with a complete surface: if a registration above
    // threw, the scope is rolled back and this is never created. A factory that
    // throws is an install failure too, and the same rollback applies.
    if (this.#background === undefined && this.#surface.createBackground !== undefined) {
      this.#background = this.#surface.createBackground(agent)
    }
    return added
  }

  /** Report this scope's installed surface; state never changes here. */
  reportInstalled(): void {
    const masked = this.#masked ?? []
    this.#surface.log.info(
      `sigil: agent ${this.#id} uses remote tools (${this.#surface.names.join(', ')}); ${
        masked.length > 0
          ? `the inherited ${masked.join(', ')} are masked`
          : 'no inherited tool needed masking'
      }`,
    )
  }

  /** Revoke this scope's own registrations, keeping the inherited-name denial. */
  revokeRegistrations(): void {
    for (const dispose of this.#registrations.splice(0).toReversed()) {
      try {
        dispose()
      } catch (error) {
        this.#surface.log.warn(
          `sigil: revoking agent ${this.#id}'s remote tool failed: ${describeError(error)}`,
        )
      }
    }
    this.#registered.clear()
  }

  /**
   * Release this scope's effects and hand back its background teardown.
   *
   * The returned promise is already caught, so storing it cannot become an
   * unhandled rejection when a teardown fails.
   *
   * @param agentDisposed - true when dsh disposed the Agent scope, which also
   *   releases the disabled masks and the native presentation; false on plugin
   *   unload, which keeps that closed policy for the still-live Agent.
   * @returns the background settle to await, or undefined when it had none.
   */
  revoke(agentDisposed: boolean): Promise<void> | undefined {
    this.revokeRegistrations()
    this.#release(this.#replacementDenials)
    if (agentDisposed) {
      this.#release(this.#disabledDenials)
      this.#releasePresentation()
    }
    const background = this.#background
    this.#background = undefined
    // Cancel the agent's background work only after its tools are gone, so
    // nothing it caused can schedule new work for an agent that no longer
    // resolves them.
    const settling = background?.dispose().catch((error: unknown) => {
      this.#surface.log.warn(
        `sigil: agent ${this.#id} background work did not stop cleanly: ${describeError(error)}`,
      )
    })
    this.#surface.log.info(`sigil: agent ${this.#id} no longer uses remote tools`)
    return settling
  }

  /** Release one mask group without stranding sibling effects on an error. */
  #release(denials: Array<() => void>): void {
    for (const dispose of denials.splice(0).toReversed()) {
      try {
        dispose()
      } catch (error) {
        this.#surface.log.warn(
          `sigil: revoking agent ${this.#id}'s mask failed: ${describeError(error)}`,
        )
      }
    }
  }

  /** Drop the retained native presentation, when this scope ever set one. */
  #releasePresentation(): void {
    const presentation = this.#presentation
    this.#presentation = undefined
    if (presentation === undefined) return
    try {
      presentation()
    } catch (error) {
      this.#surface.log.warn(
        `sigil: revoking agent ${this.#id}'s native presentation failed: ${describeError(error)}`,
      )
    }
  }
}

/** Per-agent installation of the remote tool surface. */
export class RemoteToolInstaller {
  readonly #surface: RemoteSurface
  readonly #installations = new Map<string, ScopeInstallation>()
  /** Background cancellations that have not settled yet; awaited on unload. */
  readonly #disposals: Array<Promise<void>> = []
  #disposed = false

  constructor(options: RemoteToolInstallerOptions) {
    // The Agent boundary shares the plugin's capture store with global `res`;
    // dsh's per-call token keeps concurrent scopes isolated.
    const definitions = options.definitions.map(options.errorBoundary.adapt)
    const names = definitions.map((definition) => definition.name)
    this.#surface = {
      log: options.log,
      definitions,
      names,
      maskNames: [...new Set([...names, ...(options.maskedNames ?? [])])],
      createBackground: options.createBackground,
    }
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
    const known = this.#installations.get(agent.id)
    if (known !== undefined && known.complete) return false
    const installation = known ?? this.#adopt(agent)
    // Fail-closed ordering belongs to the object: native presentation and both
    // deny groups land before the first definition does.
    installation.decide(agent)
    let added: number
    try {
      added = installation.register(agent)
    } catch (error) {
      // Roll the attempt back to the denial: a surface that cannot be installed
      // in full must not stay half remote and half missing without saying so.
      installation.revokeRegistrations()
      throw error
    }
    installation.reportInstalled()
    return added > 0
  }

  /**
   * Release one disposed Agent's effects, including its disabled masks/native.
   * @param id - agent identity.
   * @returns whether anything was installed for that agent.
   */
  remove(id: string): boolean {
    return this.#revoke(id, true)
  }

  /**
   * The one revocation path for a scope.
   *
   * `remove` releases an Agent's whole scope; `dispose` walks the same path with
   * the narrower unload range, so the disabled built-in policy survives a reload.
   */
  #revoke(id: string, agentDisposed: boolean): boolean {
    const installation = this.#installations.get(id)
    if (installation === undefined) return false
    this.#installations.delete(id)
    const settling = installation.revoke(agentDisposed)
    if (settling !== undefined) this.#disposals.push(settling)
    return true
  }

  /** Track one agent's installation under its id. */
  #adopt(agent: AgentToolTarget): ScopeInstallation {
    const installation = new ScopeInstallation(agent, this.#surface)
    this.#installations.set(agent.id, installation)
    return installation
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
      for (const id of this.#installations.keys()) this.#revoke(id, false)
    }
    await Promise.allSettled(this.#disposals.splice(0))
  }
}
