/**
 * One node link: the handshake state machine, the request/response correlation,
 * and the online/offline transitions of one accepted `/sigil` socket.
 *
 * The link owns exactly what a socket owns — its challenge nonce, its pending
 * requests, its registry transitions — and nothing global. The plugin keeps the
 * `node_id -> link` index, so a socket that dies can only retract its own node.
 *
 * Failure vocabulary is the close codes from the protocol contract: 4001 for a
 * rejected key or signature, 4002 for an incompatible version, 4006 for bytes
 * that are not a legal frame in this phase, 4007 for a name another online node
 * holds. A close reason is short and machine-irrelevant; the diagnostic detail
 * (which includes the full public key on a rejected handshake) goes to the log.
 */
import type { Logger } from '@deepseek-ai/cordis'
import { WebSocket, type RawData } from 'ws'
import type { SigilToWeaved } from './protocol.gen.js'
import {
  CLOSE_BAD_FRAME,
  CLOSE_NAME_CONFLICT,
  CLOSE_SHUTDOWN,
  CLOSE_UNAUTHORIZED,
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  METHOD_NODE_PING,
  PROTOCOL_VERSION,
  closeReason,
} from './protocol.gen.js'
import {
  authPayload,
  createNonce,
  decodeSignature,
  encodeBase64,
  formatPublicKey,
  verifyAuth,
  type TrustedKey,
} from './auth.js'
import { SigilError, describeError } from './errors.js'
import { decodeNodeMessage, type NodeFrame } from './frame.js'
import { evaluateHello } from './handshake.js'
import { PendingRequests } from './pending.js'
import type { NodeIdentity, NodeRegistry } from './registry.js'
import { createUlid } from './ulid.js'

/** Handshake phases this link can be in. */
type Phase = 'hello' | 'auth' | 'ready' | 'closed'

/** RFC 6455 internal-error close code, used when our own handler fails. */
const CLOSE_INTERNAL_ERROR = 1011
/** How long a disposing plugin waits for a graceful close before terminating. */
const SHUTDOWN_GRACE_MS = 1000

/** Everything one link needs from its owner. */
export interface SigilLinkOptions {
  /** The upgraded socket, owned by this link once handed over. */
  readonly socket: WebSocket
  /** Parsed trust list, shared across links. */
  readonly trusted: readonly TrustedKey[]
  /** Registry this link publishes into. */
  readonly registry: NodeRegistry
  /** Logger for handshake rejections and transitions. */
  readonly log: Logger
  /** Clock, injectable for tests and for consistent timestamps. */
  readonly now: () => Date
  /** Called once, after admission, to publish the live link. */
  readonly onAttach: (nodeId: string, link: SigilLink) => void
  /** Called after the admitted node goes offline, to retract the live link. */
  readonly onDetach: (nodeId: string, link: SigilLink) => void
  /** Called once when the socket is closed, admitted or not. */
  readonly onClosed: (link: SigilLink) => void
}

/** Read one WebSocket payload as UTF-8 text. */
function toText(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

/** The plugin's side of one node connection. */
export class SigilLink {
  readonly #options: SigilLinkOptions
  readonly #pending = new PendingRequests()
  #phase: Phase = 'hello'
  #closing = false
  #attached = false
  #nodeId: string | undefined
  #identity: NodeIdentity | undefined
  #publicKey: Buffer | undefined
  #payload: Buffer | undefined

  constructor(options: SigilLinkOptions) {
    this.#options = options
  }

  /** Registry identity of the admitted node, once the handshake completed. */
  get nodeId(): string | undefined {
    return this.#nodeId
  }

  /** Requests currently awaiting a terminal event. */
  get pendingCount(): number {
    return this.#pending.size
  }

  /** Attach socket listeners. Callers hand the socket over at this point. */
  start(): void {
    const { socket, log } = this.#options
    socket.on('message', (data, isBinary) => {
      this.#onMessage(data, isBinary)
    })
    socket.on('close', () => {
      this.#onClose()
    })
    socket.on('error', (error) => {
      log.warn(`sigil: node link error: ${describeError(error)}`)
    })
  }

  /**
   * Send one `node.ping` and wait for its single terminal answer.
   * @param deadlineMs - relative deadline for the node and for the local timer.
   * @param signal - caller cancellation from the tool execution.
   * @throws SigilError with the failure the wire already names.
   */
  async ping(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#phase !== 'ready' || this.#nodeId === undefined) {
      throw new SigilError('node_offline', 'the node link is not established')
    }
    const id = createUlid()
    const response = this.#pending.expect({
      id,
      method: METHOD_NODE_PING,
      deadlineMs,
      signal,
    })
    try {
      this.#send({
        type: 'request',
        id,
        method: METHOD_NODE_PING,
        params: {},
        deadline_ms: deadlineMs,
      })
    } catch (error) {
      // The socket refused the frame, so no answer can arrive: fail this and
      // every other waiter instead of letting their timers expire misleadingly.
      this.#pending.failAll(
        new SigilError('node_offline', 'the node link is not writable', { cause: error }),
      )
    }
    await response
  }

  /**
   * Close the link as part of plugin disposal.
   * @param graceMs - how long to wait for the close handshake before terminating.
   * @returns resolves once the socket is closed.
   */
  shutdown(graceMs: number = SHUTDOWN_GRACE_MS): Promise<void> {
    const { socket } = this.#options
    const { promise, resolve } = Promise.withResolvers<void>()
    if (socket.readyState === WebSocket.CLOSED) resolve()
    else socket.once('close', () => resolve())
    if (socket.readyState !== WebSocket.CLOSED) this.#closeWith(CLOSE_SHUTDOWN)
    const timer = setTimeout(() => socket.terminate(), graceMs)
    timer.unref()
    void promise.then(() => clearTimeout(timer))
    return promise
  }

  /** Route one socket message, containing any failure of our own handler. */
  #onMessage(data: RawData, isBinary: boolean): void {
    if (this.#phase === 'closed') return
    try {
      this.#onFrame(data, isBinary)
    } catch (error) {
      this.#options.log.error(`sigil: node frame handler failed: ${describeError(error)}`)
      this.#closeWith(CLOSE_INTERNAL_ERROR, 'internal error')
    }
  }

  /** Decode one payload and advance the state machine. */
  #onFrame(data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.#closeWith(CLOSE_BAD_FRAME, 'binary frames are not part of the protocol')
      return
    }
    const decoded = decodeNodeMessage(toText(data))
    if (!decoded.ok) {
      this.#closeWith(CLOSE_BAD_FRAME, decoded.detail)
      return
    }
    this.#dispatch(decoded.frame)
  }

  /** Advance the state machine by one accepted frame. */
  #dispatch(frame: NodeFrame): void {
    switch (this.#phase) {
      case 'hello':
        this.#onHello(frame)
        return
      case 'auth':
        this.#onAuth(frame)
        return
      case 'ready':
        if (frame.type === 'response') {
          this.#onResponse(frame)
          return
        }
        this.#closeWith(CLOSE_BAD_FRAME, `unexpected ${frame.type} frame after welcome`)
        return
      default:
        return
    }
  }

  #onHello(frame: NodeFrame): void {
    if (frame.type !== 'hello') {
      this.#closeWith(CLOSE_BAD_FRAME, `expected hello, received ${frame.type}`)
      return
    }
    const verdict = evaluateHello(frame, this.#options.trusted)
    if (!verdict.ok) {
      this.#options.log.warn(`sigil: rejected handshake: ${verdict.detail}`)
      this.#closeWith(verdict.code, verdict.detail)
      return
    }
    const nonce = createNonce()
    this.#nodeId = verdict.identity.node_id
    this.#identity = verdict.identity
    this.#publicKey = verdict.publicKey
    this.#payload = authPayload(nonce, frame.node_id, PROTOCOL_VERSION)
    this.#send({ type: 'challenge', nonce: encodeBase64(nonce) })
    this.#phase = 'auth'
  }

  #onAuth(frame: NodeFrame): void {
    if (frame.type !== 'auth') {
      this.#closeWith(CLOSE_BAD_FRAME, `expected auth, received ${frame.type}`)
      return
    }
    const signature = decodeSignature(frame.signature)
    const publicKey = this.#publicKey
    const payload = this.#payload
    const keyText = publicKey === undefined ? 'unknown' : formatPublicKey(publicKey)
    if (
      signature === undefined ||
      publicKey === undefined ||
      payload === undefined ||
      !verifyAuth(publicKey, payload, signature)
    ) {
      this.#options.log.warn(
        `sigil: rejected handshake: node ${String(this.#nodeId)} (${keyText}) did not prove possession of its private key`,
      )
      this.#closeWith(CLOSE_UNAUTHORIZED, 'signature did not verify')
      return
    }
    const identity = this.#identity
    if (identity === undefined) {
      this.#closeWith(CLOSE_INTERNAL_ERROR, 'handshake lost its hello state')
      return
    }
    const admission = this.#options.registry.admit(identity, this.#options.now())
    if (!admission.ok) {
      this.#options.log.warn(
        `sigil: rejected handshake: node ${identity.node_id} asked for name ${identity.name}, which another online node holds`,
      )
      this.#closeWith(CLOSE_NAME_CONFLICT, 'name already online')
      return
    }
    this.#phase = 'ready'
    this.#attached = true
    this.#options.onAttach(identity.node_id, this)
    this.#send({
      type: 'welcome',
      node_id: identity.node_id,
      protocol_version: PROTOCOL_VERSION,
      heartbeat: {
        ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
        pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
      },
    })
    this.#options.log.info(`sigil: node ${identity.name} (${identity.node_id}) is online`)
  }

  #onResponse(frame: NodeFrame): void {
    if (frame.type !== 'response') return
    const nodeId = this.#nodeId
    if (nodeId !== undefined) this.#options.registry.touch(nodeId, this.#options.now())
    const settled = this.#pending.settle(
      frame.id,
      frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error },
    )
    if (!settled) {
      this.#options.log.warn(`sigil: ignoring response for unknown request ${frame.id}`)
    }
  }

  /** Idempotent teardown of an admitted node. */
  #onClose(): void {
    this.#phase = 'closed'
    this.#pending.failAll(new SigilError('node_offline', 'the node disconnected'))
    this.#options.onClosed(this)
    if (!this.#attached) return
    this.#attached = false
    const nodeId = this.#nodeId
    if (nodeId === undefined) return
    this.#options.registry.markOffline(nodeId, this.#options.now())
    this.#options.onDetach(nodeId, this)
    this.#options.log.info(`sigil: node ${nodeId} is offline`)
  }

  /** Send one frame to the node. */
  #send(frame: SigilToWeaved): void {
    this.#options.socket.send(JSON.stringify(frame))
  }

  /** Close with a protocol code, logging the detail that the reason omits. */
  #closeWith(code: number, detail?: string): void {
    if (this.#closing) return
    this.#closing = true
    this.#phase = 'closed'
    if (detail !== undefined) this.#options.log.warn(`sigil: closing ${code}: ${detail}`)
    const reason = closeReason(code)
    try {
      this.#options.socket.close(code, reason)
    } catch {
      this.#options.socket.terminate()
    }
  }
}
