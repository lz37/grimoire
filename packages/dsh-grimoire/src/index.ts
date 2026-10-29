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
 * describes nodes. `read`, `write`, `edit`, `bash`, `pwsh`, `glob`, and `grep`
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
import { parseTrustedKeys } from './auth.js'
import { describeError } from './errors.js'
import { SigilLink, type HeartbeatBudget } from './link.js'
import {
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  SIGIL_WS_PATH,
} from './protocol.gen.js'
import { createEditTool } from './edit-tool.js'
import { createReadTool } from './read-tool.js'
import { NodeRegistry } from './registry.js'
import { createGlobTool, createGrepTool } from './search-tool.js'
import type { SearchFanoutConfig } from './search-fanout.js'
import { createShellTool } from './shell-tool.js'
import { createResTool } from './tool.js'
import { RemoteToolInstaller, type AgentToolTarget } from './tool-install.js'
import { createWriteTool } from './write-tool.js'
import { WorkspaceCatalog } from './workspace-catalog.js'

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

/** Plugin configuration. */
export interface Config {
  /** Public keys allowed to complete the handshake. */
  readonly trusted: TrustedEntry[]
  /** Liveness budget advertised to every node and enforced by every link. */
  readonly heartbeat: HeartbeatConfig
  /** Cross-node search fan-out and result budgets. */
  readonly search: SearchFanoutConfig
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
})

/**
 * Register the `/sigil` upgrade and the `res` tool, then install the remote
 * `read`/`write`/`edit`/`bash`/`pwsh`/`glob`/`grep` surface into every Agent
 * scope.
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
  /** Live links, by node id, for the `status` action. */
  const links = new Map<string, SigilLink>()
  /** Every accepted socket, admitted or still handshaking, for disposal. */
  const accepted = new Set<SigilLink>()
  const log = ctx.logger(name)
  const now = (): Date => new Date()
  const server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    // Protocol frames are tiny; a large inbound payload is a node bug, not data
    // this slice can use, so ws closes 1009 instead of buffering it.
    maxPayload: 1 << 20,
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
            const text = `节点 ${replacement.name} 已替换：node_id ${replacement.previousNodeId} -> ${replacement.nodeId}。请重新确认节点状态与 workspace 列表。`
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

  ctx.tools.register(
    createResTool({
      registry,
      catalog,
      search,
      linkFor: (nodeId) => links.get(nodeId),
    }),
  )

  const linkFor = (nodeId: string): SigilLink | undefined => links.get(nodeId)

  const installer = new RemoteToolInstaller({
    log,
    definitions: [
      createReadTool({ registry, linkFor, ctx }),
      createWriteTool({ registry, linkFor, ctx }),
      createEditTool({ registry, linkFor, ctx }),
      createShellTool('bash', { registry, linkFor }),
      createShellTool('pwsh', { registry, linkFor }),
      createGlobTool({ registry, linkFor, ctx }),
      createGrepTool({ registry, linkFor, ctx }),
    ],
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
    },
  })

  ctx.on('agent/created', ({ agent }) => {
    try {
      installer.install(toolTarget(agent))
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
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) {
      try {
        installer.install(toolTarget(agent))
      } catch (error) {
        // A live agent cannot be failed closed by aborting its creation, so the
        // denial inside `install` is the closed state; keep the rest served.
        log.error(
          `sigil: remote tool backfill failed for agent ${String(agent.id)}: ${describeError(error)}`,
        )
      }
    }
    return () => installer.dispose()
  })
}
