import { WebSocketServer } from 'ws'

import { describeError } from '#sigil/errors'

import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import type { WebSocket } from 'ws'

import type { SigilLogger } from '#sigil/logger'

/** Everything one hub server needs. */
export interface SigilServerOptions {
  /** Inbound frame cap, exported by the protocol contract. */
  readonly maxPayload: number
  /** Connection sink; called after a successful upgrade. */
  readonly onConnection: (socket: WebSocket) => void
  /** Logger for upgrade failures. */
  readonly log: SigilLogger
}

/**
 * One `noServer` WebSocket server with an idempotent close.
 *
 * The WebSocket server owned by a hub.
 *
 * It is deliberately separate from the HTTP server that supplies upgrades:
 * dsh's host mounts `handleUpgrade` on its own route, while the SDK's tests can
 * listen on a loopback port directly. The server never knows about registries,
 * handshakes, or dsh; it hands each upgraded socket to the hub.
 */
export class SigilServer {
  readonly #server: WebSocketServer
  readonly #options: SigilServerOptions
  #closed = false

  constructor(options: SigilServerOptions) {
    this.#options = options
    this.#server = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: options.maxPayload,
    })
  }

  /**
   * Complete one HTTP upgrade.
   *
   * A malformed upgrade or a closed server destroys the raw socket rather than
   * leaving it half-owned; the hub's route already unregistered, so nothing can
   * complete a handshake on this listener afterwards.
   */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.#closed) {
      socket.destroy()
      return
    }
    try {
      this.#server.handleUpgrade(request, socket, head, (websocket) => {
        this.#options.onConnection(websocket)
      })
    } catch (error) {
      this.#options.log.warn(`sigil: refusing upgrade request: ${describeError(error)}`)
      socket.destroy()
    }
  }

  /** Stop accepting upgrades; the hub closes its links before this resolves. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#server.close((error) => {
      if (error !== undefined) {
        this.#options.log.warn(`sigil: websocket server close: ${describeError(error)}`)
      }
      resolve()
    })
    await promise
  }
}
