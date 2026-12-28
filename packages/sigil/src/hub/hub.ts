import { describeError, SigilError } from '#sigil/errors'
import { LinkDirectory } from '#sigil/hub/links'
import { SigilServer } from '#sigil/hub/server'
import { MAX_FRAME_BYTES } from '#sigil/protocol.gen'
import { SigilLink } from '#sigil/sigil/link'
import { NodeRegistry } from '#sigil/sigil/registry'

import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import type { WebSocket } from 'ws'

import type { SigilLogger } from '#sigil/logger'
import type { RequestBinding } from '#sigil/protocol.gen'
import type { TrustedKey } from '#sigil/sigil/auth'
import type { NodeNotice } from '#sigil/sigil/frame'
import type { HeartbeatBudget, LinkRequestOptions } from '#sigil/sigil/link'
import type { NodeReplacement } from '#sigil/sigil/registry'

/** Default request budget for a caller that does not have a method policy. */
const DEFAULT_DEADLINE_MS = 10_000

/** Everything one hub needs to run. */
export interface SigilHubOptions {
  /** Parsed trust list, shared by every accepted link. */
  readonly trusted: readonly TrustedKey[]
  /** Liveness budget enforced by links and advertised in `welcome`. */
  readonly heartbeat: HeartbeatBudget
  /** Clock used for registry timestamps and handshakes. */
  readonly now: () => Date
  /** Destination for handshake, takeover, and liveness diagnostics. */
  readonly log: SigilLogger
}

/** One request routed by registry name. */
export interface SigilRequestOptions {
  /** Relative budget; omitted uses the hub's small-request default. */
  readonly deadlineMs?: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
  /** Streaming fragments for this request. */
  readonly onEvent?: LinkRequestOptions['onEvent']
  /** Agent identity for attributed requests, leases and foreground shell ownership. */
  readonly agent?: string
  /** Audit label: which session issued the call. */
  readonly session?: string
  /**
   * Authenticated node identity and workspace registration the caller resolved
   * before routing. The request is refused when the alias selects another node.
   */
  readonly binding?: RequestBinding
}

/** A listener the hub calls for an identity replacement. */
export type IdentityReplacedListener = (replacement: NodeReplacement) => void

/** A listener the hub calls for one unsolicited node notice. */
export type NoticeListener = (link: SigilLink, notice: NodeNotice) => void

/** A listener the hub calls when any accepted socket is gone. */
export type LinkClosedListener = (link: SigilLink) => void

/** A listener the hub calls once per admitted node link. */
export type NodeAdmittedListener = (link: SigilLink) => void

/**
 * One owned WebSocket endpoint and its admitted links.
 *
 * The one endpoint that serves every node connection in a process.
 *
 * `SigilHub` is the transport owner: it accepts upgrades, runs the handshake
 * through `SigilLink`, keeps the `node_id -> link` index, and routes a request
 * by registry name. It deliberately knows nothing about dsh, tools, prompts, or
 * Agent scopes; the host adapts those concerns around this class.
 *
 * The hub's callbacks are the seam a host uses to react to facts it owns:
 * `onIdentityReplaced` when an offline name is reused by a new node,
 * `onNotify` for unsolicited node messages, and `onClosed` when any accepted
 * socket is gone. None of those callbacks are required to exist.
 */
export class SigilHub {
  /** Registry of every node this hub has admitted, by id and by name. */
  readonly registry = new NodeRegistry()

  readonly #options: SigilHubOptions
  readonly #server: SigilServer
  readonly #links = new LinkDirectory()
  readonly #accepted = new Set<SigilLink>()
  readonly #identityListeners = new Set<IdentityReplacedListener>()
  readonly #noticeListeners = new Set<NoticeListener>()
  readonly #closedListeners = new Set<LinkClosedListener>()
  readonly #admittedListeners = new Set<NodeAdmittedListener>()
  #closed = false

  constructor(options: SigilHubOptions) {
    this.#options = options
    this.#server = new SigilServer({
      maxPayload: MAX_FRAME_BYTES,
      log: options.log,
      onConnection: (socket) => {
        this.#accept(socket)
      },
    })
    options.log.info(
      `sigil: node heartbeat: ping every ${options.heartbeat.pingIntervalMs}ms, drop after ${options.heartbeat.pongTimeoutMs}ms without a pong`,
    )
  }

  /** Number of accepted sockets, including still-handshaking ones. */
  acceptedCount(): number {
    return this.#accepted.size
  }

  /** Complete one HTTP upgrade from the host's web server. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#server.handleUpgrade(request, socket, head)
  }

  /** The live link for one admitted identity. */
  linkFor(nodeId: string): SigilLink | undefined {
    return this.#links.get(nodeId)
  }

  /**
   * Route one request by registry name.
   *
   * A name with no record is `node_unknown`; a record with no online status or
   * no attached link is `node_offline`. Those are decisions the hub can make
   * before a frame reaches the wire, so the caller never has to guess whether a
   * node is merely slow or genuinely absent.
   */
  async request<Result = unknown>(
    node: string,
    method: string,
    params: unknown,
    options: SigilRequestOptions = {},
  ): Promise<Result> {
    const meta = this.registry.findByName(node)
    if (meta === undefined) {
      throw new SigilError('node_unknown', `no node is registered as ${node}`, {
        delivery: 'unsent',
      })
    }
    if (options.binding !== undefined && options.binding.node_id !== meta.node_id) {
      throw new SigilError(
        'node_offline',
        `node ${node} resolves to ${meta.node_id}, not the bound node ${options.binding.node_id}`,
        { delivery: 'unsent' },
      )
    }
    if (meta.status !== 'online') {
      throw new SigilError('node_offline', `node ${node} is offline`, { delivery: 'unsent' })
    }
    const link = this.#links.get(meta.node_id)
    if (link === undefined) {
      throw new SigilError('node_offline', `node ${node} has no live link`, {
        delivery: 'unsent',
      })
    }
    return link.request<Result>(method, params, {
      deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
      signal: options.signal,
      onEvent: options.onEvent,
      agent: options.agent,
      session: options.session,
      ...(options.binding === undefined ? {} : { binding: options.binding }),
    })
  }

  /** Observe an offline alias being taken by a different node identity. */
  onIdentityReplaced(listener: IdentityReplacedListener): () => void {
    this.#identityListeners.add(listener)
    return () => this.#identityListeners.delete(listener)
  }

  /** Observe unsolicited `notify` frames from admitted nodes. */
  onNotify(listener: NoticeListener): () => void {
    this.#noticeListeners.add(listener)
    return () => this.#noticeListeners.delete(listener)
  }

  /** Observe every accepted socket's close, admitted or not. */
  onClosed(listener: LinkClosedListener): () => void {
    this.#closedListeners.add(listener)
    return () => this.#closedListeners.delete(listener)
  }

  /**
   * Observe every admitted node link.
   *
   * One call per admission, so a node that reconnects is reported again: this
   * is the reconnect edge a host resumes parked work on. The link is addressable
   * when the listener runs.
   */
  onAdmitted(listener: NodeAdmittedListener): () => void {
    this.#admittedListeners.add(listener)
    return () => this.#admittedListeners.delete(listener)
  }

  /** Close every accepted link and stop accepting upgrades. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const links = [...this.#accepted]
    await Promise.allSettled(links.map(async (link) => link.shutdown()))
    this.#accepted.clear()
    this.#links.clear()
    await this.#server.close()
  }

  /** Admit one upgraded socket into the link set. */
  #accept(socket: WebSocket): void {
    if (this.#closed) {
      socket.close()
      return
    }
    const link = new SigilLink({
      socket,
      trusted: this.#options.trusted,
      registry: this.registry,
      heartbeat: this.#options.heartbeat,
      log: this.#options.log,
      now: this.#options.now,
      onAttach: (nodeId, attached) => this.#links.attach(nodeId, attached),
      onAdmitted: (admitted) => this.#emitAdmitted(admitted),
      onIdentityReplaced: (replacement) => {
        this.#emitIdentityReplaced(replacement)
      },
      onDetach: (nodeId, detached) => {
        this.#links.detach(nodeId, detached)
      },
      onNotify: (notifying, notice) => {
        this.#emitNotice(notifying, notice)
      },
      onClosed: (closed) => {
        this.#accepted.delete(closed)
        this.#emitClosed(closed)
      },
    })
    this.#accepted.add(link)
    link.start()
  }

  /** Deliver a replacement without letting one host listener break the others. */
  #emitIdentityReplaced(replacement: NodeReplacement): void {
    for (const listener of this.#identityListeners) {
      try {
        listener(replacement)
      } catch (error) {
        this.#options.log.warn(
          `sigil: identity replacement listener failed: ${describeError(error)}`,
        )
      }
    }
  }

  /** Deliver a notice without letting one host listener break the others. */
  #emitNotice(link: SigilLink, notice: NodeNotice): void {
    for (const listener of this.#noticeListeners) {
      try {
        listener(link, notice)
      } catch (error) {
        this.#options.log.warn(`sigil: notice listener failed: ${describeError(error)}`)
      }
    }
  }

  /** Deliver a close without letting one host listener break the others. */
  #emitClosed(link: SigilLink): void {
    for (const listener of this.#closedListeners) {
      try {
        listener(link)
      } catch (error) {
        this.#options.log.warn(`sigil: close listener failed: ${describeError(error)}`)
      }
    }
  }

  /** Deliver an admission without letting one host listener break the others. */
  #emitAdmitted(link: SigilLink): void {
    for (const listener of this.#admittedListeners) {
      try {
        listener(link)
      } catch (error) {
        this.#options.log.warn(`sigil: admission listener failed: ${describeError(error)}`)
      }
    }
  }
}
