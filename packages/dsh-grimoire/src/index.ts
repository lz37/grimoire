/**
 * sigil — the dsh side of the grimoire node link (M0a).
 *
 * The plugin owns one exact WebSocket upgrade path (`/sigil`), the handshake that
 * proves a node holds the private half of a trusted Ed25519 key, an in-memory
 * registry of the nodes that completed it, and the `res` tool the model uses to
 * look at them. Every accepted socket belongs to the plugin's fiber: disposing
 * the plugin unregisters the route AND closes the sockets, so a reload cannot
 * leave a half-served node behind.
 *
 * It deliberately does no remote work beyond `node.ping`, and never substitutes
 * local execution for a node that is missing.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { WebSocketServer } from 'ws'
import { parseTrustedKeys } from './auth.js'
import { describeError } from './errors.js'
import { SigilLink } from './link.js'
import { SIGIL_WS_PATH } from './protocol.gen.js'
import { NodeRegistry } from './registry.js'
import { createResTool } from './tool.js'

/** Plugin name registered with the Loader. */
export const name = 'dsh-grimoire'

/** Services this plugin consumes. */
export const inject = ['webServer', 'tools']

/** One trusted node key. */
export interface TrustedEntry {
  /** Informational label; the registry identity is the node's `hello` name. */
  readonly name?: string
  /** Full public key: `ed25519:` followed by 64 lowercase hex characters. */
  readonly key: string
}

/** Plugin configuration. */
export interface Config {
  /** Public keys allowed to complete the handshake. */
  readonly trusted: TrustedEntry[]
}

/** Runtime configuration schema for the sigil plugin. */
export const Config: z<Config> = z.object({
  trusted: z
    .array(
      z.object({
        name: z.string(),
        key: z.string().required(),
      }),
    )
    .default([]),
})

/**
 * Register the `/sigil` upgrade and the `res` tool.
 * @param ctx - context owning the web server, the tool registry, and disposal.
 * @param config - validated patch-row config; `trusted` defaults to empty.
 * @throws Error when a configured trusted key is not a valid public key.
 */
export function apply(ctx: Context, config?: Config): void {
  const trusted = parseTrustedKeys(config?.trusted ?? [])
  const registry = new NodeRegistry()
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

  const handler = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    try {
      server.handleUpgrade(req, socket, head, (websocket) => {
        const link = new SigilLink({
          socket: websocket,
          trusted,
          registry,
          log,
          now,
          onAttach: (nodeId, attached) => {
            links.set(nodeId, attached)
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
      now,
      linkFor: (nodeId) => links.get(nodeId),
    }),
  )
}
