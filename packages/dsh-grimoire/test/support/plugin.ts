import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SIGIL_WS_PATH } from 'sigil'
import { recordingLogger } from 'sigil/testing'

import { Config, apply } from '#dsh-grimoire/index'
import { apply as applyMode } from '#dsh-grimoire/mode'

import { sessionFixture } from './session.js'

import type { Agent, SessionStartSource } from '@deepseek-ai/dsh-agent'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRegistry, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolOutcome } from 'arcanist'
import type { LogLine } from 'sigil/testing'

import type { AgentToolScope } from '#dsh-grimoire/tools/install'

/** The canonical outcome one adapter tool returns. */
export interface ToolResult<Value> {
  readonly isError: boolean
  readonly value: Value
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly execution?: ToolOutcome['execution']
}

/** Build the execution context one adapter call reads from a fake Agent. */
export function toolExecution(
  agent?: { readonly id: string },
  signal: AbortSignal = new AbortController().signal,
): ToolRunContext {
  const callId = ToolCallId('call')
  const argumentsValue: unknown = {}
  const fixture: object = {
    callId,
    rootCallId: callId,
    name: 'call',
    arguments: argumentsValue,
    signal,
    token: Symbol('call'),
    ...(agent === undefined ? {} : { agent }),
    deferContext: () => {},
    concludeTurn: () => {},
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture supplies only fields the adapter reads; Cordis owns the branded token
  return fixture as ToolRunContext
}

/** Run one adapter tool and read its canonical outcome. */
export async function executeTool<Value>(
  definition: ToolDefinition,
  args: object,
  exec: ToolRunContext,
): Promise<ToolResult<Value>> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- adapter tool results use the documented canonical shape
  return (await definition.execute(args, exec)) as ToolResult<Value>
}

/** Narrow the fake Agent to the host Agent face a pre-step event carries. */
export function asHostAgent(agent: object): Agent {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake Agent implements only the host-observed surface
  return agent as Agent
}

/** What one agent scope may mask and register. */
interface Layer {
  readonly tools: Map<string, ToolDefinition>
  readonly restrictions: Array<{ readonly deny: readonly string[] }>
}

/** What a test may attach to one fake Agent at creation. */
export interface FakeAgentOptions {
  /** Preset name the session header reports, the table's preferred lookup key. */
  readonly agentPreset?: string
  /** Durable session origin; it survives a cold resume. */
  readonly origin?: 'subagent'
  /** Supply an existing Session when inherited or restored history matters. */
  readonly session?: Session
  readonly source?: SessionStartSource
}

/** One live fake agent: identity plus the scoped registry face. */
type FakeAgentTools = AgentToolScope & { get(name: string): ToolDefinition | undefined }

export interface FakeAgent {
  readonly id: string
  /** The lifecycle state the host would report; a notice must not change it. */
  readonly status: 'idle' | 'running'
  readonly session: Session
  readonly ctx: {
    readonly tools: FakeAgentTools & {
      getRegistration(name: string): ToolDefinition | undefined
      setRoot(registry: ToolRegistry): () => void
    }
    get(name: string): unknown
    on(
      event: 'session/event',
      listener: (session: unknown, event: { readonly type: string }) => void,
    ): () => void
    inject(
      dependencies: readonly string[],
      callback: (scope: unknown) => unknown,
    ): { dispose(): void }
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

  /** The face the plugin sees as the process-global `ctx.tools`. */
  get face(): {
    register(definition: ToolDefinition): () => void
    get(name: string, scope?: { readonly id: string }): ToolDefinition | undefined
    restrict(filter: { readonly deny: readonly string[] }): () => void
  } {
    return {
      register: (definition) => this.#register(this.global, definition),
      get: (name, scope) =>
        scope === undefined ? this.global.get(name) : this.visible(scope.id).get(name),
      restrict: () => {
        throw new Error('restrict() needs an agent scope')
      },
    }
  }

  /** Create the scoped registry face for one agent. */
  scope(id: string): FakeAgentTools {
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
  readonly codeMode?: Partial<Config['codeMode']>
  readonly memory?: Config['memory']
  /** Optional liveness budget; omitted keeps the protocol defaults. */
  readonly heartbeat?: Config['heartbeat']
  /** Which session preset the mode row installs for; defaults to `*`. */
  readonly modePreset?: string
  /** Mount mode before the host publishes its service. */
  readonly modeBeforeHost?: boolean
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
    const sessionId = SessionId(id)
    const session =
      agentOptions.session ??
      sessionFixture(
        buildSessionHeader(sessionId, {
          createdAt: 0,
          ...(agentOptions.agentPreset === undefined
            ? {}
            : { agentPreset: agentOptions.agentPreset }),
          ...(agentOptions.origin === undefined ? {} : { origin: agentOptions.origin }),
        }),
      )
    const tools = registry.scope(id)
    let root: ToolRegistry | undefined
    return {
      id,
      status: 'idle',
      session,
      ctx: {
        tools: {
          ...tools,
          get: (name) => root?.get(name),
          getRegistration: (name) => tools.get(name),
          setRoot: (selected) => {
            if (root !== undefined) throw new Error('An Agent tool root is already selected')
            const remove = selected.include({
              get: (name) => tools.get(name),
              getAll: () => [...registry.visible(id).values()],
            })
            root = selected
            return () => {
              root = undefined
              remove()
            }
          },
        },
        get: () => undefined,
        inject: () => ({ dispose: () => undefined }),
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

  /** Dispatch one event through the real event bus, listeners included. */
  const dispatch = (event: string, payload: unknown): void => {
    ;(events.emit as (...args: unknown[]) => void)(event, payload)
  }

  const services = new Map<string, unknown>(Object.entries(options.services ?? {}))
  const fixture: object = {
    logger: () => recordingLogger(logs),
    provide: (name: string, value: unknown) => {
      services.set(name, value)
      Object.defineProperty(ctx, name, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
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
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const dispose: unknown = events.events.on(event, handler)
      if (typeof dispose !== 'function') {
        throw new Error(`Cordis did not return a disposer for ${event}`)
      }
      const remove = dispose
      return () => {
        Reflect.apply(remove, undefined, [])
      }
    },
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
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the double implements only the Cordis surface the plugin reads
  const ctx: Context = fixture as Context

  const mountMode = () => applyMode(ctx, { preset: options.modePreset ?? '*' })
  if (options.modeBeforeHost) mountMode()

  // `Config` supplies the heartbeat defaults the loader would have applied.
  // Arcanist's LSP hints are opt-in here: they make detection requests after an
  // open or mutation, so a test that is not about them keeps its wire quiet.
  // A real home can require a durable journal even when this fixture has no
  // storage service. Capture both paths in an isolated home while apply
  // starts. Durable memory startup opens asynchronously after installing the
  // surface, so restore the environment before awaiting that readiness.
  // The default-path test (results: false) already supplies its own home.
  const ownedHome =
    options.results === false ? undefined : await mkdtemp(join(tmpdir(), 'grimoire-dsh-home-'))
  const previous = process.env['DSH_HOME']
  if (ownedHome !== undefined) process.env['DSH_HOME'] = ownedHome
  let startup: Promise<void> | undefined
  try {
    const started = apply(
      ctx,
      Config({
        trusted: options.trusted,
        heartbeat: options.heartbeat,
        lsp: { configHints: false, ...options.lsp },
        ...(options.codeMode === undefined ? {} : { codeMode: options.codeMode }),
        ...(options.memory === undefined ? {} : { memory: options.memory }),
        ...(options.preset === undefined ? {} : { preset: options.preset }),
        ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
        ...(options.results ? { results: options.results } : {}),
      }),
    )
    if (started !== undefined) startup = started
  } finally {
    if (previous === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = previous
  }
  if (startup !== undefined) await startup
  if (!options.modeBeforeHost) mountMode()

  const server = createServer()
  server.on('upgrade', (req, socket, head) => {
    void routes[0].handler(req, socket, head)
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('test server did not bind a TCP address')
  }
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
      try {
        dispatch('agent/created', { agent, source: agentOptions?.source ?? 'startup' })
      } catch (error) {
        agents.delete(id)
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
    },
    async close() {
      for (const dispose of disposers.splice(0)) {
        // oxlint-disable-next-line no-await-in-loop -- effect disposers share server state and must settle in order
        await dispose()
      }
      const closed = Promise.withResolvers<void>()
      server.close(() => {
        closed.resolve()
      })
      await closed.promise
      if (ownedHome !== undefined) await rm(ownedHome, { recursive: true, force: true })
    },
  }
}
