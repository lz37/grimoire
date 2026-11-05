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
 * The surface is deliberately split by plane. `res` is global because it only
 * describes nodes. `read`, `write`, `edit`, `shell`, `glob`, and `grep`
 * are installed per Agent instead: they replace the inherited local read, file
 * mutations, shell, and file search inside each agent scope, so the model's file
 * access, commands, and searches go to a `res://fs/<node>/...` path on a node and
 * never to this machine, while every other tool stays exactly as the deployment
 * composed it. The plugin registers no global file, shell, or search tool, and a
 * process with no agents gets no remote surface at all — an agent that cannot be
 * served remotely keeps no read, write, edit, shell, or search rather than
 * falling back locally.
 *
 * The remote file tools take part in the host's filesystem policy plane without
 * owning a `ctx.fs`: each call resolves an `FsTarget` whose key is the node
 * identity plus the requested path, asks the `fs/write-intent` or
 * `fs/edit-intent` waterfall what guard to send, and reports the resulting
 * version as `fs/observed`. A deployment's observation policy therefore governs
 * remote files exactly as it governs local ones, and a deployment without one
 * keeps the node's own unguarded behavior.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { WebSocketServer } from 'ws'
import { createArcanist } from '#src/arcanist/runtime'
import { ApprovalQueue } from '#src/approval/queue'
import {
  APPROVAL_PROMPT_MAX_MS,
  APPROVAL_PROMPT_MIN_MS,
  APPROVAL_PROMPT_MS,
  type ApprovalSurface,
} from '#src/approval/request'
import { createApprovalsTool } from '#src/approval/tool'
import type { GrantTable } from '#src/grant'
import { asMcpIdleStop, deliverMcpIdleStopped } from '#src/notices/mcp-idle'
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
import { createDeleteTool } from '#src/tools/fs/delete'
import { createEditTool } from '#src/tools/fs/edit'
import { JobCursors, createJobTools } from '#src/tools/jobs/tool'
import { LspSchedulers } from '#src/tools/lsp/scheduler'
import { createLspTool } from '#src/tools/lsp/tool'
import { createReadTool } from '#src/tools/read/tool'
import { createGlobTool, createGrepTool } from '#src/tools/search/tool'
import type { SearchFanoutConfig } from '#src/tools/search/fanout'
import { createShellTool } from '#src/tools/shell/tool'
import { ensureStorageDomains, type OpenedStorageDomains } from '#src/storage/global'
import { createResTool } from '#src/tools/res/tool'
import { SigilToolErrorBoundary } from '#src/tools/harness'
import { RemoteToolInstaller, type AgentToolTarget } from '#src/tools/install'
import { MASKED_TOOL_NAMES } from '#src/tools/policy'
import { createWriteTool } from '#src/tools/fs/write'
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
  /**
   * Protected-change requests.
   *
   * A protected write, edit or delete is a change request: a subagent's is
   * queued for its main agent, and a main agent's asks the human through dsh's
   * approval seam. This section owns only how long that question waits.
   */
  readonly approval: ApprovalConfig
  /**
   * Node grants by Agent preset or id, plus the `default` entry.
   *
   * Every filesystem, search, and resource call resolves the calling Agent's
   * roots from this table; an Agent with no entry (and no application-attached
   * grant) is refused before its request reaches a node. Kept as validated data
   * rather than a schema of node names, because node names are deployment
   * aliases and roots are node-native paths.
   */
  readonly grants: GrantTable
  /** Per-Agent result snapshot limits. */
  readonly results: ResultConfig
}

/** How long one approval prompt waits for the human. */
export interface ApprovalConfig {
  /**
   * Milliseconds before a prompt expires and the change is refused as
   * `approval_expired`.
   *
   * Expiry is not an answer: a queued request stays pending, and the human may
   * still forward it later.
   */
  readonly promptMs: number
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
  // Protected changes are a decision, not an operation: the defaults are the
  // frozen prompt budget. A deployment can shorten the wait, never remove it.
  approval: z
    .object({
      promptMs: z
        .natural()
        .min(APPROVAL_PROMPT_MIN_MS)
        .max(APPROVAL_PROMPT_MAX_MS)
        .default(APPROVAL_PROMPT_MS),
    })
    .default({}),
  // Grants are deployment data keyed by Agent preset or id, not a fixed schema:
  // node names are aliases and roots are target-native paths. `#src/grant`
  // validates every entry before it authorizes anything, so an arbitrary value
  // here can never widen access.
  grants: z.any().default({}),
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
 * Register the `/sigil` upgrade and the `res` tool, then install the remote
 * `read`/`write`/`edit`/`lsp`/`shell`/`glob`/`grep` and the
 * `job_output`/`job_list`/`job_kill` surface into every
 * Agent scope.
 *
 * `write` and `edit` own one diagnostics scheduler per agent, so a mutation that
 * carries an `lsp` receipt can append a fast server's findings to its own result
 * and deliver a slow one as a later message, without delaying the file result
 * past a short budget or changing it.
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
  // Validated when a call resolves, not here: a malformed entry fails that call
  // closed instead of preventing the plugin from serving the rest.
  const grants: GrantTable = config?.grants ?? {}
  /** Per-Agent result snapshots: in memory, never durable, never logged. */
  const results = new ResultStore(config?.results ?? {})
  const search: SearchFanoutConfig = {
    maxMachines: config?.search.maxMachines ?? 8,
    fraction: config?.search.fraction === undefined ? 0.5 : config.search.fraction,
    maxRootsPerMachine: config?.search.maxRootsPerMachine ?? 4,
    concurrency: config?.search.concurrency ?? 4,
    deadlineMs: config?.search.deadlineMs ?? 30_000,
    maxResultsPerRoot: config?.search.maxResultsPerRoot ?? 50,
  }
  const registry = new NodeRegistry()
  const catalog = new WorkspaceCatalog()
  const toolErrors = new SigilToolErrorBoundary()
  ctx.on('tools/result', (exec) => {
    toolErrors.clear(exec.token)
  })
  ctx.effect(() => () => {
    toolErrors.clearAll()
  })
  /** Per-agent read cursors, one family per live agent and external job id. */
  const jobCursors = new JobCursors()
  /** Live links, by node id, for the `status` action. */
  const links = new Map<string, SigilLink>()
  /** Every accepted socket, admitted or still handshaking, for disposal. */
  const accepted = new Set<SigilLink>()
  const log = ctx.logger(name)
  const now = (): Date => new Date()

  // Open the global layer's domains once the storage facility is live. Tool
  // paths resolve them structurally (`ctx.get('storageDomain')`), so a missing
  // facility simply means `res://global` answers `storage_unavailable`; an open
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
   * Pending protected changes, one store for the plugin process.
   *
   * It lives exactly as long as the plugin: a request parked by a subagent is
   * answerable only while this conversation exists, and unloading the plugin
   * drops every one rather than letting a reload inherit a decision nobody made.
   */
  const approvals = new ApprovalQueue()
  /**
   * The one way a plugin-originated message reaches an agent's conversation.
   *
   * Everything that talks to an agent on its own — an approval decision, a node
   * identity replacement, an MCP server the node reclaimed — uses this door, so a
   * later change to how messages are labelled or delivered happens once.
   * Delivery is best-effort: an agent that has gone away must not turn an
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
   * What every approval path shares: the queue, the prompt budget, the context
   * the seam is resolved from, and the one way a notice reaches an agent.
   *
   * Injection uses the same door the node-identity notice already uses, and is
   * best-effort: an agent that has gone away must not turn a delivered decision
   * into a second failure.
   */
  const approvalSurface: ApprovalSurface = {
    queue: approvals,
    promptMs: config?.approval.promptMs ?? APPROVAL_PROMPT_MS,
    ctx,
    inject: injectAgentMessage,
  }

  /**
   * Deliver one unsolicited node notice to the agents it concerns.
   *
   * A notice names its node by id while a grant names it by registry name, so the
   * notice is resolved through the registry first. Reclamation is the node's own
   * decision: this side only tells the agents that could have used the server, and
   * never starts it again itself.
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
      grants,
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
  const arcanist = createArcanist({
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
            arcanist.forgetNode(replacement.previousNodeId)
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

  // The global and Agent boundaries share one token-keyed failure projector.
  ctx.tools.register(
    toolErrors.adapt(
      createResTool({
        registry,
        catalog,
        search,
        grants,
        results,
        linkFor: (nodeId) => links.get(nodeId),
        // `open` pushes rules and a skill index into the calling conversation; the
        // global tier comes from this process's storage domain, and the delivery
        // state is the one compaction and disposal above keep aligned.
        ctx,
        push: contextPush,
        hooks: arcanist.hooks,
        // A closed workspace cannot be the target of an approved change.
        approval: approvals,
      }),
    ),
  )

  const linkFor = (nodeId: string): SigilLink | undefined => links.get(nodeId)

  /**
   * Per-agent diagnostics.
   *
   * The map is only the lookup the mutation tools use; each scheduler is created
   * with one agent's installation and disposed with it, so a notice can only ever
   * reach the agent whose write or edit produced it, on either channel.
   */
  const lspSchedulers = new LspSchedulers()
  const mutationDeps = {
    registry,
    linkFor,
    grants,
    ctx,
    // The deployment decides whether mutations ask for formatting; the model never
    // does, so its tool arguments carry no such switch.
    formatOnWrite,
    hooks: arcanist.hooks,
    lspSchedulerFor: lspSchedulers.for.bind(lspSchedulers),
    // A protected mutation is a change request: the three fs tools route the
    // refusal through this surface instead of retrying it themselves.
    approval: approvalSurface,
  }

  const installer = new RemoteToolInstaller({
    log,
    errorBoundary: toolErrors,
    maskedNames: MASKED_TOOL_NAMES,
    definitions: [
      createReadTool({ registry, linkFor, ctx, grants }, results),
      createWriteTool(mutationDeps),
      createEditTool(mutationDeps),
      createDeleteTool(mutationDeps),
      createApprovalsTool({ linkFor, approval: approvalSurface }),
      createLspTool({ registry, linkFor, grants }),
      createShellTool({ registry, linkFor, grants, results }),
      createGlobTool({ registry, linkFor, ctx, grants }),
      createGrepTool({ registry, linkFor, ctx, grants }),
      ...createJobTools({ registry, linkFor, cursors: jobCursors, grants }),
    ],
    createBackground: (agent) => {
      const inject = agent.inject
      if (inject === undefined) return undefined
      const scheduler = lspSchedulers.create(agent.id, {
        log,
        append: (text) => {
          inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        },
      })
      return {
        dispose: async () => {
          lspSchedulers.retire(agent.id, scheduler)
          await scheduler.dispose()
        },
      }
    },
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

  /** Install one Agent and keep its dedupe history aligned with its messages. */
  const installAgent = (agent: Agent): void => {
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
    // Read cursors belong to the reader, not to the job, so they die with it: a
    // later agent created under the same id must read each job from its own
    // first chunk instead of inheriting a position it never reached. Nothing of
    // the disposed agent's family is kept.
    jobCursors.forget(String(agent.id))
    // Snapshots belong to the Agent, not to the node or the conversation that
    // produced them; a later Agent reusing an id starts with no old results.
    results.disposeAgent(String(agent.id))
    // A parked protected change belongs to the two agents that can act on it;
    // a later agent reusing either id must not inherit a decision it never made.
    approvals.discardAgent(String(agent.id))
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
      // Pending protected changes are decisions this conversation never made;
      // unloading the plugin must not leave one answerable by a later reload.
      approvals.dispose()
    }
  })
}
