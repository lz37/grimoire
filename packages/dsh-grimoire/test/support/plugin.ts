import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { SIGIL_WS_PATH } from 'sigil'
import { recordingLogger } from 'sigil/testing'

import { Config, apply } from '#dsh-grimoire/index'
import { apply as applyMode } from '#dsh-grimoire/mode'

import type { AddressInfo } from 'node:net'

import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { LogLine } from 'sigil/testing'

import type { AgentToolScope } from '#dsh-grimoire/tools/install'

/** What one agent scope may mask and register. */
interface Layer {
  readonly tools: Map<string, ToolDefinition>
  readonly restrictions: Array<{ readonly deny: readonly string[] }>
}

/** What a test may attach to one fake Agent at creation. */
export interface FakeAgentOptions {
  /** Preset name the session header reports, the table's preferred lookup key. */
  readonly agentPreset?: string
  /** Id of the live Agent whose scoped context created this one, when any. */
  readonly owner?: string
  /** Durable session origin; a resumed subagent may have no live owner. */
  readonly origin?: string
}

/** One live fake agent: identity plus the scoped registry face. */
export interface FakeAgent {
  readonly id: string
  /** The lifecycle state the host would report; a notice must not change it. */
  readonly status: 'idle' | 'running'
  /** The session face the preset table reads: only the preset header matters here. */
  readonly session: {
    readonly header: {
      readonly agentPreset?: string
      readonly origin?: string
    }
  }
  readonly ctx: {
    readonly tools: AgentToolScope
    on(
      event: 'session/event',
      listener: (session: unknown, event: { readonly type: string }) => void,
    ): () => void
    inject(dependencies: readonly string[], callback: (scope: unknown) => unknown): void
  }
  readonly injected: readonly UserMessage[]
  /**
   * Everything that could open or steer a turn: `followup`, `steer`, and a
   * waking `send`. A notice that stays out of this list is one that lets an idle
   * Agent stay idle.
   */
  readonly wakes: readonly UserMessage[]
  inject(message: UserMessage): void
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  send(message: UserMessage, target: unknown, wakeup: boolean): void
  emit(event: string): void
  disposeEvents(): void
}

/**
 * The tool registry stand-in: global layer, per-agent layers, restrictions.
 *
 * It follows dsh's resolution rules that matter here: a scope's own
 * registrations shadow inherited ones, a restriction masks only INHERITED names
 * for that scope, and registration inside one layer refuses a duplicate name.
 * That is enough to observe where the remote `read` lands and what an agent can
 * resolve, without standing up a whole dsh process.
 */
export class FakeToolRegistry {
  readonly global = new Map<string, ToolDefinition>()
  readonly layers = new Map<string, Layer>()
  /** Agent ids whose scoped registration refuses, to exercise fail-closed install. */
  readonly refusing = new Set<string>()
  /** Native declarations observed by the test double, including duplicates. */
  readonly nativeCalls: string[] = []
  /** Simulate a deployment whose agents inherit PTC unless opted out. */
  ptcByDefault = false
  readonly #native = new Set<string>()

  /** The face the plugin sees as the process-global `ctx.tools`. */
  get face(): {
    register(definition: ToolDefinition): () => void
    get(name: string, scope?: object): ToolDefinition | undefined
    restrict(filter: { readonly deny: readonly string[] }): () => void
  } {
    return {
      register: (definition) => this.#register(this.global, definition),
      get: (name, scope) =>
        scope === undefined
          ? this.global.get(name)
          : this.visible((scope as FakeAgent).id).get(name),
      restrict: () => {
        throw new Error('restrict() needs an agent scope')
      },
    }
  }

  /** Create the scoped registry face for one agent. */
  scope(id: string): AgentToolScope {
    return {
      get: (name) => this.visible(id).get(name),
      register: (definition) => {
        if (this.refusing.has(id)) throw new Error(`scoped registration refused for ${id}`)
        return this.#register(this.#layer(id).tools, definition)
      },
      restrict: (filter) => {
        if (filter.deny.includes('run_code')) throw new Error('run_code is reserved')
        const layer = this.#layer(id)
        layer.restrictions.push(filter)
        return () => {
          const index = layer.restrictions.indexOf(filter)
          if (index >= 0) layer.restrictions.splice(index, 1)
        }
      },
      presentAs: () => {
        this.nativeCalls.push(id)
        this.#native.add(id)
        return () => this.#native.delete(id)
      },
    }
  }

  /** What one agent resolves: own layer over inherited, restrictions applied. */
  visible(id: string): Map<string, ToolDefinition> {
    const layer = this.layers.get(id)
    const denied = new Set(layer?.restrictions.flatMap((filter) => [...filter.deny]) ?? [])
    const view = new Map<string, ToolDefinition>()
    for (const [name, definition] of this.global) {
      if (!denied.has(name)) view.set(name, definition)
    }
    for (const [name, definition] of layer?.tools ?? []) view.set(name, definition)
    if (this.ptcByDefault && !this.#native.has(id)) {
      view.set('run_code', { name: 'run_code' } as ToolDefinition)
    }
    return view
  }

  /** Names a scope registered itself. */
  own(id: string): string[] {
    return [...(this.layers.get(id)?.tools.keys() ?? [])].sort()
  }

  /** How many restrictions a scope currently carries. */
  restrictionCount(id: string): number {
    return this.layers.get(id)?.restrictions.length ?? 0
  }

  #layer(id: string): Layer {
    let layer = this.layers.get(id)
    if (layer === undefined) {
      layer = { tools: new Map(), restrictions: [] }
      this.layers.set(id, layer)
    }
    return layer
  }

  /** Insert into one layer, refusing a duplicate name exactly as dsh does. */
  #register(target: Map<string, ToolDefinition>, definition: ToolDefinition): () => void {
    if (target.has(definition.name)) {
      throw new Error(`tool "${definition.name}" is already registered in this layer`)
    }
    target.set(definition.name, definition)
    return () => {
      if (target.get(definition.name) === definition) target.delete(definition.name)
    }
  }
}

/**
 * One running plugin, its socket endpoint, and the fake agent plane.
 *
 * A plugin host whose cordis side models the parts sigil actually uses: the
 * global tool layer, one layer per agent scope, per-agent restrictions, the
 * agent lifecycle events, and the `/sigil` upgrade route.
 */
export interface PluginHost {
  readonly registry: FakeToolRegistry
  readonly url: string
  readonly logs: LogLine[]
  /**
   * The real cordis event plane the plugin dispatches on. A test registers
   * `fs/observed` or `fs/write-intent` listeners here exactly as a host plugin
   * would, and they resolve with the framework's own ordering.
   */
  readonly events: Context
  /** What one agent resolves by name. */
  tool(agent: string, name: string): ToolDefinition | undefined
  /** Create and announce one agent; a listener failure rejects creation. */
  createAgent(id: string, options?: FakeAgentOptions): FakeAgent
  /** Return one existing agent without announcing its creation again. */
  agent(id: string): FakeAgent | undefined
  /** Announce one agent's disposal and forget it. */
  disposeAgent(id: string): void
  /** Run every plugin effect disposer and stop the server. */
  close(): Promise<void>
}

/** Everything one plugin host seeds before the plugin loads. */
export interface PluginHostOptions {
  readonly trusted: Config['trusted']
  /** Agents that already exist when the plugin loads (the backfill case). */
  readonly agents?: readonly string[]
  /** Global tools composed before the plugin loads, e.g. a local `read`. */
  readonly tools?: readonly ToolDefinition[]
  /** Optional language-server overrides, e.g. `{ formatOnWrite: true }`. */
  readonly lsp?: Partial<Config['lsp']>
  /** Optional liveness budget; omitted keeps the protocol defaults. */
  readonly heartbeat?: Config['heartbeat']
  /** Which session preset the mode row installs for; defaults to `*`. */
  readonly modePreset?: string
  /**
   * Optional services this deployment mounts, exposed to the plugin through
   * `ctx.get(name)`. `attachments` and `llm` are the two optional services the
   * remote surface reads; a host that omits them must reach the plugin's own
   * refusal rather than fail to load.
   */
  readonly services?: Readonly<Record<string, unknown>>
  /** Optional overrides for the preset declaration the plugin ships. */
  readonly preset?: Partial<Config['preset']>
  /** Host-plane MCP servers, exactly as trusted plugin configuration spells them. */
  readonly mcp?: Config['mcp']
  /**
   * Host result directory.
   *
   * Absent keeps a per-host temporary directory, so a test never writes into the
   * machine's real Harness home. `false` omits the section entirely, which is
   * what a test proving the plugin's own default path needs.
   */
  readonly results?: Config['results'] | false
}

/** Start the plugin against the stand-in registry and a real HTTP server. */
export async function startPlugin(options: PluginHostOptions): Promise<PluginHost> {
  const logs: LogLine[] = []
  const registry = new FakeToolRegistry()
  for (const definition of options.tools ?? []) registry.global.set(definition.name, definition)
  const routes: WebUpgradeRoute[] = []
  const disposers: Array<() => unknown> = []
  const agents = new Map<string, FakeAgent>()
  /**
   * The event plane is a real cordis Context rather than a stand-in: the plugin's
   * `fs/observed` emissions and its `fs/write-intent` / `fs/edit-intent`
   * waterfalls must resolve listeners with the framework's own ordering and
   * ancestor rules, exactly as they do in a host.
   */
  const events = new Context()

  const agentFor = (id: string, agentOptions: FakeAgentOptions = {}): FakeAgent => {
    const injected: UserMessage[] = []
    const wakes: UserMessage[] = []
    const listeners = new Map<
      string,
      Set<(session: unknown, event: { readonly type: string }) => void>
    >()
    return {
      id,
      status: 'idle',
      session: {
        header: {
          ...(agentOptions.agentPreset === undefined
            ? {}
            : { agentPreset: agentOptions.agentPreset }),
          ...(agentOptions.origin === undefined ? {} : { origin: agentOptions.origin }),
        },
      },
      ctx: {
        tools: registry.scope(id),
        inject: () => undefined,
        on: (event, listener) => {
          let scoped = listeners.get(event)
          if (scoped === undefined) {
            scoped = new Set()
            listeners.set(event, scoped)
          }
          scoped.add(listener)
          return () => scoped.delete(listener)
        },
      },
      injected,
      wakes,
      inject: (message) => {
        injected.push(message)
      },
      followup: (message) => {
        wakes.push(message)
      },
      steer: (message) => {
        wakes.push(message)
      },
      send: (message) => {
        wakes.push(message)
      },
      emit: (event) => {
        for (const listener of listeners.get('session/event') ?? []) {
          listener(undefined, { type: event })
        }
      },
      disposeEvents: () => listeners.clear(),
    }
  }
  for (const id of options.agents ?? []) agents.set(id, agentFor(id))
  /** Runtime ownership: child id → the Agent whose scope created it. */
  const owners = new Map<string, string>()

  /** Dispatch one event through the real event bus, listeners included. */
  const dispatch = (event: string, payload: unknown): void => {
    ;(events.emit as (...args: unknown[]) => void)(event, payload)
  }

  const services = new Map<string, unknown>(Object.entries(options.services ?? {}))
  const ctx = {
    logger: () => recordingLogger(logs),
    provide: (name: string, value: unknown) => {
      services.set(name, value)
      ;(ctx as unknown as Record<string, unknown>)[name] = value
      return () => {
        services.delete(name)
      }
    },
    effect: (callback: () => () => unknown) => {
      disposers.push(callback())
    },
    // Cordis' `ctx.inject(deps, cb)` starts `cb` in a child fiber once every named
    // service is active, and leaves it pending while one is missing. The double
    // keeps the observable half: the callback runs now when the deployment
    // provides those services, and not at all when it does not. The named
    // services are resolved onto the scope the callback receives, so it reads
    // them exactly as it would from a real fiber.
    inject: (deps: readonly string[], callback: (scope: Context) => unknown) => {
      if (!deps.every((name) => services.has(name))) return undefined
      const resolved: Record<string, unknown> = {}
      for (const name of deps) resolved[name] = services.get(name)
      callback(Object.assign(Object.create(ctx), resolved))
      return undefined
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) =>
      events.on(event as never, handler as never) as unknown as () => void,
    emit: (event: string, ...args: unknown[]) => {
      ;(events.emit as (...all: unknown[]) => void)(event, ...args)
    },
    waterfall: (event: string, ...args: unknown[]) =>
      (events.waterfall as (...all: unknown[]) => unknown)(event, ...args),
    tools: registry.face,
    get: (name: string) => services.get(name),
    agents: {
      list: () => [...agents.values()],
      get: (id: string) => agents.get(id),
      // Runtime ownership, exactly the relation the plugin asks about: a child
      // is owned by the Agent whose scope created it, not by durable lineage.
      isOwnedBy: (id: string, owner: { readonly id: string }) =>
        owners.get(String(id)) === String(owner.id),
      roots: () => [...agents.values()].filter((agent) => !owners.has(agent.id)),
    },
    webServer: {
      registerUpgrade: (route: WebUpgradeRoute) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  } as unknown as Context

  // `Config` supplies the heartbeat defaults the loader would have applied.
  // Arcanist's LSP hints are opt-in here: they make detection requests after an
  // open or mutation, so a test that is not about them keeps its wire quiet.
  // The host result directory is this run's own unless the test pinned one:
  // a suite must never write into the machine's real Harness home.
  const ownedResults =
    options.results === undefined ? await mkdtemp(join(tmpdir(), 'grimoire-results-')) : undefined
  apply(
    ctx,
    Config({
      trusted: options.trusted,
      heartbeat: options.heartbeat,
      lsp: { configHints: false, ...options.lsp },
      ...(options.preset === undefined ? {} : { preset: options.preset }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
      ...(options.results === false
        ? {}
        : { results: ownedResults === undefined ? options.results : { path: ownedResults } }),
    }),
  )
  applyMode(ctx, { preset: options.modePreset ?? '*' })

  const server = createServer()
  server.on('upgrade', (req, socket, head) => {
    void routes[0].handler(req, socket, head)
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address() as AddressInfo
  return {
    registry,
    url: `ws://127.0.0.1:${address.port}${SIGIL_WS_PATH}`,
    logs,
    events,
    tool: (agent, name) => registry.visible(agent).get(name),
    agent: (id) => agents.get(id),
    createAgent(id, agentOptions) {
      const agent = agentFor(id, agentOptions)
      agents.set(id, agent)
      if (agentOptions?.owner !== undefined) owners.set(id, agentOptions.owner)
      try {
        dispatch('agent/created', { agent })
      } catch (error) {
        agents.delete(id)
        owners.delete(id)
        throw error
      }
      return agent
    },
    disposeAgent(id) {
      const agent = agents.get(id)
      if (agent === undefined) return
      dispatch('agent/disposed', { agent })
      agent.disposeEvents()
      agents.delete(id)
      // Runtime ownership is a live-entry fact: a reused id is a new Agent
      // whose creator is whatever created it this time.
      owners.delete(id)
    },
    async close() {
      for (const dispose of disposers.splice(0)) await dispose()
      const closed = Promise.withResolvers<void>()
      server.close(() => {
        closed.resolve()
      })
      await closed.promise
      if (ownedResults !== undefined) await rm(ownedResults, { recursive: true, force: true })
    },
  }
}
