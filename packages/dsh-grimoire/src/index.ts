/**
 * sigil — the dsh side of the grimoire node link.
 *
 * The plugin owns one exact WebSocket upgrade path (`/sigil`), the handshake that
 * proves a node holds the private half of a trusted Ed25519 key, an in-memory
 * registry of the nodes that completed it, and the model-facing tools that look
 * at them. Every accepted socket belongs to the plugin's fiber: disposing the
 * plugin unregisters the route AND closes the sockets, so a reload cannot leave
 * a half-served node behind.
 *
 * Two live sockets for one `node_id` are never allowed: the newer authenticated
 * connection replaces the older one, which is closed 4003, and the registry's
 * generation fence keeps the losing socket from touching the winner on its way
 * out. Liveness is proven by the link's own ping watchdog rather than assumed
 * from the registry, with the budget this configuration advertises in `welcome`.
 *
 * The model-facing surface is arcanist's, and it is Agent-scoped. One
 * process-wide runtime backs the field-based tools — `node`, `workspace`,
 * `anchor`, `read`, `write`, `edit`, `delete`, `global*`, `result`, `mcp`,
 * `lsp`, `shell`, `glob`, `grep`, and the three `job_*` tools — and every one of
 * them is registered into each Agent scope, so an agent that cannot be served
 * remotely keeps no read, write, edit, shell, or search rather than falling back
 * to this machine. Nothing is registered globally: a process with no agents has
 * an empty model surface, and masking the inherited local tools is the closed
 * state rather than a fallback. The tool descriptions live in the core; this
 * module only decides what they run against.
 *
 * Two per-Agent facts outlive a call. The anchor table remembers the default
 * node and workspace each Agent pinned, copied to a subagent at creation so a
 * delegated conversation starts where its creator was, and the `result`
 * snapshots belong to the Agent that produced them.
 *
 * The remote file tools no longer own an `FsTarget` or a policy plane: the core
 * addresses a node by field and the node decides what a path means, which is the
 * field-addressed contract this slice implements.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { createTools } from 'arcanist'
import { WebSocketServer } from 'ws'
import { createArcanistRuntime } from '#src/adapter/runtime'
import { toDshTool } from '#src/adapter/tool'
import { createLspHints } from '#src/lsp-hints/runtime'
import { asMcpIdleStop, deliverMcpIdleStopped } from '#src/notices/mcp-idle'
import { registerWorkflowSection } from '#src/prompt/workflow'
import { ContextPush } from '#src/push/context-push'
import {
  RESULT_MAX_BYTES_PER_AGENT,
  RESULT_TTL_MS,
  ResultStore,
  type ResultConfig,
} from '#src/results/store'
import {
  describeError,
  parseTrustedKeys,
  SigilLink,
  type HeartbeatBudget,
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  type NodeNotice,
  SIGIL_WS_PATH,
  NodeRegistry,
} from 'sigil'
import type { SearchFanoutConfig } from '#src/tools/search/fanout'
import { ensureStorageDomains, type OpenedStorageDomains } from '#src/storage/global'
import { SigilToolErrorBoundary } from '#src/tools/harness'
import { RemoteToolInstaller, type AgentToolTarget } from '#src/tools/install'
import { MASKED_TOOL_NAMES } from '#src/tools/policy'
import { WorkspaceCatalog } from '#src/resources/workspace-catalog'

/** Plugin name registered with the Loader. */
export const name = 'dsh-grimoire'

/** Services this plugin consumes: the socket to serve, tools, and live agents. */
export const inject = ['webServer', 'tools', 'agents']

/** One trusted node key. */
export interface TrustedEntry {
  /**
   * Model-visible routing alias, unique across the trust list. This is the only
   * source of a node's address: the peer's `hello.name` is just a self-report.
   */
  readonly name: string
  /** Full public key: `ed25519:` followed by 64 lowercase hex characters. */
  readonly key: string
}

/** Liveness budget as it appears in plugin configuration. */
export interface HeartbeatConfig {
  /** Milliseconds between heartbeats; defaults to the protocol's 20s. */
  readonly pingIntervalMs: number
  /** Milliseconds without a pong before a link is dropped; defaults to 45s. */
  readonly pongTimeoutMs: number
}

/** Language-server behavior applied to file mutations. */
export interface LspConfig {
  /**
   * Format a written or edited file with the workspace's formatter.
   *
   * Off by default: a deployment that never asked for it keeps the exact wire and
   * results it had before this option existed. When on, `write` and `edit` ask the
   * node, which performs one formatting pass inside the mutation and reports what
   * that pass did. A pass that is unsupported or fails never turns the mutation into
   * a failure — the bytes as written stay on disk.
   */
  readonly formatOnWrite: boolean
  /**
   * Append one LSP configuration example after a workspace is opened, or after a
   * write/edit finds no configured server for that file type.
   *
   * On by default. Off means no detection request is made at all: Arcanist neither
   * asks the node which root markers exist nor appends a message. It is independent
   * of {@link formatOnWrite}, and weaved has no equivalent option — the hint is a
   * dsh-side reading of the bundled example table, never a node behavior.
   */
  readonly configHints: boolean
}

/** Plugin configuration. */
export interface Config {
  /** Public keys allowed to complete the handshake. */
  readonly trusted: TrustedEntry[]
  /** Liveness budget advertised to every node and enforced by every link. */
  readonly heartbeat: HeartbeatConfig
  /** Cross-node search fan-out and result budgets. */
  readonly search: SearchFanoutConfig
  /** Language-server behavior applied to `write` and `edit`. */
  readonly lsp: LspConfig
  /** Per-Agent result snapshot limits. */
  readonly results: ResultConfig
}

/** Runtime configuration schema for the sigil plugin. */
export const Config: z<any, Config> = z.object({
  trusted: z
    .array(
      z.object({
        // Required, not defaulted: a missing alias is a configuration error, not
        // a row to fill in from the node's self-reported name.
        name: z.string().required(),
        key: z.string().required(),
      }),
    )
    .default([]),
  heartbeat: z
    .object({
      pingIntervalMs: z.natural().min(1).default(HEARTBEAT_PING_INTERVAL_MS),
      pongTimeoutMs: z.natural().min(1).default(HEARTBEAT_PONG_TIMEOUT_MS),
    })
    .default({}),
  // Off by default, so a deployment that never writes this section keeps the
  // exact mutations it had before the option existed.
  lsp: z
    .object({
      formatOnWrite: z.boolean().default(false),
      // On by default: a workspace starts with no servers, and one short labelled
      // example is what keeps that from looking like a broken tool.
      configHints: z.boolean().default(true),
    })
    .default({}),
  search: z
    .transform(
      z.object({
        maxMachines: z.natural().min(1).default(8),
        // Schemastery defaults replace both null and undefined. Apply this default
        // after object validation so the documented null escape hatch survives.
        fraction: z.union([z.percent(), z.const(null)]),
        maxRootsPerMachine: z.natural().min(1).default(4),
        concurrency: z.natural().min(1).default(4),
        deadlineMs: z.natural().min(1).default(30_000),
        maxResultsPerRoot: z.natural().min(1).max(1000).default(50),
      }),
      (search): SearchFanoutConfig => {
        // The inner schema has already populated every numeric default. Its patch
        // input type still marks those fields optional, so name the validated output.
        const resolved = search as SearchFanoutConfig
        return {
          ...resolved,
          fraction: search.fraction === undefined ? 0.5 : search.fraction,
        }
      },
    )
    .default({}),
  // Result snapshots are an Agent-local safety valve, not durable storage. The
  // defaults are the contract: one hour sliding TTL and 64 MiB per Agent.
  results: z
    .object({
      ttlMs: z.natural().min(1).default(RESULT_TTL_MS),
      maxBytesPerAgent: z.natural().min(1).default(RESULT_MAX_BYTES_PER_AGENT),
    })
    .default({}),
})

/**
 * Register the `/sigil` upgrade, build the one arcanist runtime, and install
 * its tool surface into every Agent scope.
 *
 * Nothing is registered globally: the field-based tools resolve an Agent's
 * anchor, so they only mean something inside an Agent, and a process with no
 * agents exposes no remote tool at all. The workflow section is the exception —
 * it is one prompt block for the whole plugin, not a tool.
 *
 * The runtime is process-wide because everything it holds is: the anchor table,
 * the workspace mirror, the node chains, and the snapshot store describe the
 * links this process serves, not one conversation. Only the RPC face is per
 * call, because only it carries the call's signal.
 * @param ctx - context owning the web server, the tool registry, and disposal.
 * @param config - validated patch-row config; `trusted` defaults to empty.
 * @throws Error when a trusted row has no alias, an illegal or duplicate alias,
 *   a duplicate key, or a key that is not a valid public key. The list is parsed
 *   here, before the upgrade route exists, so a broken configuration serves
 *   nothing instead of serving half of it.
 */
export function apply(ctx: Context, config?: Config): void {
  const trusted = parseTrustedKeys(config?.trusted ?? [])
  const heartbeat: HeartbeatBudget = {
    pingIntervalMs: config?.heartbeat.pingIntervalMs ?? HEARTBEAT_PING_INTERVAL_MS,
    pongTimeoutMs: config?.heartbeat.pongTimeoutMs ?? HEARTBEAT_PONG_TIMEOUT_MS,
  }
  const formatOnWrite = config?.lsp.formatOnWrite ?? false
  const configHints = config?.lsp.configHints ?? true
  /** Per-Agent result snapshots: in memory, never durable, never logged. */
  const results = new ResultStore(config?.results ?? {})
  const registry = new NodeRegistry()
  const catalog = new WorkspaceCatalog()
  const toolErrors = new SigilToolErrorBoundary()
  ctx.on('tools/result', (exec) => {
    toolErrors.clear(exec.token)
  })
  ctx.effect(() => () => {
    toolErrors.clearAll()
  })
  /** Live links, by node id, for routing a registry name to its socket. */
  const links = new Map<string, SigilLink>()
  /** Every accepted socket, admitted or still handshaking, for disposal. */
  const accepted = new Set<SigilLink>()
  const log = ctx.logger(name)
  const now = (): Date => new Date()

  // Open the global layer's domains once the storage facility is live. Tool
  // paths resolve them structurally (`ctx.get('storageDomain')`), so a missing
  // facility simply means the global tools answer `storage_unavailable`; an open
  // failure is logged and leaves the same behaviour rather than failing the
  // plugin.
  //
  // The wait is the point. A composition loads its rows in declaration order but
  // provides services asynchronously, so a plugin that runs after the storage
  // row can still `apply` before `storageDomain` exists. A one-shot lookup there
  // answers "this deployment has none", which is indistinguishable from
  // "not yet" and would disable the whole global layer for the life of the
  // process — exactly what happened in a base + grimoire profile. Declaring the
  // dependency lets the fiber start when the facility appears and stop, closing
  // what it opened, when it goes away.
  ctx.inject(['storageDomain'], (scope) => {
    let opened: OpenedStorageDomains | undefined
    let disposed = false
    scope.effect(() => () => {
      disposed = true
      void opened?.close()
    })
    void ensureStorageDomains(scope)
      .then((domains) => {
        if (domains === undefined) return
        if (disposed) {
          void domains.close()
          return
        }
        opened = domains
      })
      .catch((error: unknown) => {
        log.warn(`sigil: global storage is unavailable: ${describeError(error)}`)
      })
  })

  /**
   * The one way a plugin-originated message reaches an agent's conversation.
   *
   * Node identity replacement and an MCP server the node reclaimed use this
   * door, so a later change to how messages are labelled or delivered happens
   * once. Delivery is best-effort: an agent that has gone away must not turn an
   * undeliverable notice into a second failure.
   */
  const injectAgentMessage = (agentId: string, text: string): boolean => {
    const target = ctx.agents.list().find((agent) => String(agent.id) === agentId)
    if (target?.inject === undefined) return false
    try {
      target.inject(
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
      )
      return true
    } catch (error) {
      log.warn(`sigil: cannot deliver message to agent ${agentId}: ${describeError(error)}`)
      return false
    }
  }

  /**
   * Deliver one unsolicited node notice to the live agents.
   *
   * A notice names its node by id, so it is resolved through the registry
   * first. Reclamation is the node's own decision: this side only tells the
   * agents, and never starts the server again itself.
   */
  const deliverNotice = (link: SigilLink, notice: NodeNotice): void => {
    const idle = asMcpIdleStop(notice)
    if (idle === undefined) return
    const nodeId = link.nodeId
    const node = nodeId === undefined ? undefined : registry.get(nodeId)?.name
    if (node === undefined) {
      log.warn(`sigil: dropping ${notice.kind} notice from an unregistered node`)
      return
    }
    deliverMcpIdleStopped({
      agents: ctx.agents.list(),
      node,
      stop: idle,
      inject: injectAgentMessage,
    })
  }

  /**
   * Arcanist.
   *
   * One instance per plugin process: the open generations and the delivered
   * claims are process-wide facts, exactly like the links they describe. It is
   * created before the `/sigil` handler so that handler can forget a replaced
   * node's scope without depending on declaration order.
   *
   * Its Agent capabilities are the narrowest the hints need: the live list,
   * looked up at delivery time, and notifications when an Agent is disposed or
   * its earlier messages are compacted. Disposal is dispatched by this module's
   * own `agent/disposed` listener, after the installer has dropped that Agent's
   * tools, so the ordering the disposal already had is unchanged.
   */
  const agentDisposed = new Set<(agentId: string) => void>()
  const agentCompacted = new Set<(agentId: string) => void>()
  /**
   * Delivery state of the `open` context push.
   *
   * It is created here, not inside the `res` tool, because its lifetime is tied to
   * events this module already dispatches: an Agent's disposal, its message
   * compaction, and a node identity replacement. The push itself clears only the
   * records each event invalidates.
   */
  const contextPush = new ContextPush()
  agentDisposed.add((agentId) => {
    contextPush.forgetAgent(agentId)
  })
  agentCompacted.add((agentId) => {
    contextPush.compacted(agentId)
  })
  const lspHints = createLspHints({
    enabled: configHints,
    log,
    agents: { list: () => ctx.agents.list() },
    onAgentDisposed: (listener) => {
      agentDisposed.add(listener)
    },
    onAgentCompacted: (listener) => {
      agentCompacted.add(listener)
    },
  })

  /**
   * The one runtime every tool runs on.
   *
   * Its inputs are the state this module already owns — the registry and the
   * live links it fills, the workspace mirror identity replacement clears, the
   * snapshot store disposal empties, the storage context and the two projections
   * the old tools reported through. The adapter does the mapping; nothing here
   * knows a wire method name.
   */
  const runtime = createArcanistRuntime({
    registry,
    linkFor: (nodeId) => links.get(nodeId),
    catalog,
    results,
    ctx,
    push: contextPush,
    formatOnWrite,
    hooks: lspHints.hooks,
    log: (message) => log.debug(message),
  })

  registerWorkflowSection(ctx, (message) => log.warn(message))

  /**
   * The model-facing definitions, built once.
   *
   * One `ToolSpec` becomes one `ToolDefinition` per process, not per Agent: the
   * adapter is stateless, and the per-call world is resolved inside `execute`
   * from the Agent's anchor, so every scope can share the same definitions.
   */
  const definitions = createTools().map((spec) =>
    toDshTool(spec, runtime.runtimeFor, (message) => log.debug(message)),
  )

  const server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    // Bound inbound messages while leaving room for both contracted 1 MiB
    // shell tails and their JSON response envelope. Oversized success answers
    // are replaced by weaved with response_too_large before they reach ws.
    maxPayload: MAX_FRAME_BYTES,
  })

  log.info(
    `sigil: node heartbeat: ping every ${heartbeat.pingIntervalMs}ms, drop after ${heartbeat.pongTimeoutMs}ms without a pong`,
  )

  const handler = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    try {
      server.handleUpgrade(req, socket, head, (websocket) => {
        const link = new SigilLink({
          socket: websocket,
          trusted,
          registry,
          heartbeat,
          log,
          now,
          // Claiming the slot is the replacement decision: whoever is published
          // last is the live link, and the loser is told so by the newcomer.
          onAttach: (nodeId, attached) => {
            const previous = links.get(nodeId)
            links.set(nodeId, attached)
            return previous
          },
          onIdentityReplaced: (replacement) => {
            catalog.clearNodeId(replacement.previousNodeId)
            // The previous identity is gone: a hint probe still running for it
            // must neither deliver nor keep a claim alive.
            lspHints.forgetNode(replacement.previousNodeId)
            // What the old machine's rules said is not what the new one's say.
            contextPush.forgetNode(replacement.previousNodeId)
            const text = `Node ${replacement.name} replaced: node_id ${replacement.previousNodeId} -> ${replacement.nodeId}. Re-check this node's status and workspace list before continuing.`
            for (const agent of ctx.agents.list()) {
              try {
                agent.inject(
                  createUserMessage({
                    content: [{ type: 'text', text }],
                    source: { kind: 'user' },
                  }),
                )
              } catch (error) {
                log.warn(
                  `sigil: cannot notify agent ${String(agent.id)} of node replacement: ${describeError(error)}`,
                )
              }
            }
          },
          onDetach: (nodeId, detached) => {
            if (links.get(nodeId) === detached) links.delete(nodeId)
          },
          // A notice answers no request: it is delivered to the agents that could
          // have used what it describes, and settles nothing.
          onNotify: (notifying, notice) => {
            try {
              deliverNotice(notifying, notice)
            } catch (error) {
              log.warn(`sigil: cannot deliver ${notice.kind} notice: ${describeError(error)}`)
            }
          },
          onClosed: (closed) => {
            accepted.delete(closed)
          },
        })
        accepted.add(link)
        link.start()
      })
    } catch (error) {
      log.warn(`sigil: refusing upgrade request: ${describeError(error)}`)
      socket.destroy()
    }
  }

  ctx.effect(() => {
    const route: WebUpgradeRoute = { path: SIGIL_WS_PATH, handler }
    const disposeRoute = ctx.webServer.registerUpgrade(route)
    return async () => {
      disposeRoute()
      await Promise.allSettled([...accepted].map((link) => link.shutdown()))
      server.close()
    }
  })

  const installer = new RemoteToolInstaller({
    log,
    errorBoundary: toolErrors,
    maskedNames: MASKED_TOOL_NAMES,
    definitions,
  })

  /**
   * Adapt one live agent to the installer's narrow face.
   *
   * The registry view is asked for THIS agent (`ctx.tools.get(name, agent)`),
   * which is the only way to see what the agent inherits; the effects are made
   * through `agent.ctx`, so they land in that agent's layer and die with it.
   */
  const toolTarget = (agent: Agent): AgentToolTarget => ({
    id: String(agent.id),
    tools: {
      get: (toolName) => ctx.tools.get(toolName, agent),
      register: (definition) => agent.ctx.tools.register(definition),
      restrict: (filter) => agent.ctx.tools.restrict(filter),
      presentAs: (mode) => agent.ctx.tools.presentAs(mode),
    },
    // A later diagnostics notice answers through the same door the
    // identity-replacement notice already uses, so it reaches this agent's
    // conversation and no other.
    inject: agent.inject.bind(agent),
  })

  /**
   * Install one Agent, inheriting the anchor of whoever created it.
   *
   * A subagent is a delegated conversation, not a different operator: it starts
   * on the node and workspace its creator was already using, because the first
   * thing a delegate does is normally read what the creator was looking at. The
   * copy is a whole-set replacement taken from the parent's current anchor, so a
   * later `anchor` call on either side changes only that side — a delegate can
   * work elsewhere without moving its creator, and vice versa.
   */
  const installAgent = (agent: Agent): void => {
    // `Agent` carries no parent field: runtime ownership is the registry's
    // question, and `isOwnedBy(child, candidate)` is the one relation that stays
    // unambiguous when unrelated providers reuse an id. A root Agent owns
    // nobody, so it inherits nobody's anchor.
    const parent = ctx.agents
      .list()
      .find((candidate) => candidate.id !== agent.id && ctx.agents.isOwnedBy(agent.id, candidate))
    if (parent !== undefined) {
      runtime.anchors.replace(String(agent.id), runtime.anchors.get(String(parent.id)))
    }
    agent.ctx.on('session/event', (_session, event) => {
      // SessionEventMap is merge-extensible: observing compaction does not make
      // this plugin depend on the package that happens to implement it.
      const type: string = event.type
      if (type !== 'compaction/end') return
      for (const listener of agentCompacted) listener(String(agent.id))
    })
    installer.install(toolTarget(agent))
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      installAgent(agent)
    } catch (error) {
      // Creation fails with us: an agent whose remote surface could not be
      // installed is not allowed to run with the local read or shell instead.
      log.error(
        `sigil: remote tools cannot be installed for agent ${String(agent.id)}: ${describeError(error)}`,
      )
      throw error
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    installer.remove(String(agent.id))
    // The anchor belongs to the Agent: a later Agent created under the same id
    // must not inherit a node and workspace it never chose.
    runtime.anchors.delete(String(agent.id))
    // Snapshots belong to the Agent, not to the node or the conversation that
    // produced them; a later Agent reusing an id starts with no old results.
    results.disposeAgent(String(agent.id))
    // A probe that outlived the agent must not deliver into a later agent that
    // reuses the same id.
    for (const listener of agentDisposed) listener(String(agent.id))
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) {
      try {
        installAgent(agent)
      } catch (error) {
        // A live agent cannot be failed closed by aborting its creation, so the
        // denial inside `install` is the closed state; keep the rest served.
        log.error(
          `sigil: remote tool backfill failed for agent ${String(agent.id)}: ${describeError(error)}`,
        )
      }
    }
    return async () => {
      await installer.dispose()
      results.dispose()
    }
  })
}
