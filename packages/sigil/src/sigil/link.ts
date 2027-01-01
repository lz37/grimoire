import { WebSocket } from 'ws'

import { SigilError, describeError } from '#sigil/errors'
import {
  CLOSE_BAD_FRAME,
  CLOSE_NAME_CONFLICT,
  CLOSE_REPLACED,
  CLOSE_SHUTDOWN,
  CLOSE_UNAUTHORIZED,
  MAX_COMMAND_CLIENTS,
  MAX_RETAINED_JOBS,
  METHOD_NODE_PING,
  PROTOCOL_VERSION,
  TRANSFER_MAX_ENDPOINTS,
  closeReason,
} from '#sigil/protocol.gen'
import {
  authPayload,
  createNonce,
  decodeSignature,
  encodeBase64,
  formatPublicKey,
  verifyAuth,
} from '#sigil/sigil/auth'
import { decodeNodeMessage } from '#sigil/sigil/frame'
import { evaluateHello } from '#sigil/sigil/handshake'
import { PendingRequests, isCommandControl } from '#sigil/sigil/pending'
import { createUlid } from '#sigil/sigil/ulid'

import type { RawData } from 'ws'

import type { SigilLogger } from '#sigil/logger'
import type { RequestBinding, SigilToWeaved } from '#sigil/protocol.gen'
import type { TrustedKey } from '#sigil/sigil/auth'
import type { NodeFrame, NodeNotice, RequestEvent } from '#sigil/sigil/frame'
import type { CancelReason } from '#sigil/sigil/pending'
import type { NodeIdentity, NodeRegistry, NodeReplacement } from '#sigil/sigil/registry'

/** Handshake phases this link can be in. */
type Phase = 'hello' | 'auth' | 'ready' | 'closed'

/** RFC 6455 internal-error close code, used when our own handler fails. */
const CLOSE_INTERNAL_ERROR = 1011
/** How long a disposing plugin waits for a graceful close before terminating. */
const SHUTDOWN_GRACE_MS = 1000

/**
 * Requests one link may have in flight at once.
 *
 * The cap is enforced before a request reaches the wire: a call that would
 * exceed it fails `overloaded` immediately instead of queueing behind work this
 * node has not even acknowledged. A node that is slow enough to hit the cap is
 * a node the model should retry later, not a node to build a backlog against.
 */
export const MAX_IN_FLIGHT_REQUESTS = 64

// A request can wait on its CLI's reply, and an agent can hand off and release every active
// shell, registered job and transfer endpoint while those replies are still on the link.
const MAX_COMMAND_CONTROL =
  MAX_COMMAND_CLIENTS + 2 * MAX_IN_FLIGHT_REQUESTS + MAX_RETAINED_JOBS + TRANSFER_MAX_ENDPOINTS

/**
 * Liveness budget for one link, in milliseconds.
 *
 * These are the plugin's own field names; `welcome` translates them into the
 * wire's snake_case form. The link enforces exactly the numbers it advertises,
 * so a node can never be dropped earlier than it was told to expect.
 */
export interface HeartbeatBudget {
  /** Milliseconds between pings while the previous one is answered. */
  readonly pingIntervalMs: number
  /** Milliseconds without a pong before the link is considered dead. */
  readonly pongTimeoutMs: number
}

/** Everything one link needs from its owner. */
export interface SigilLinkOptions {
  /** The upgraded socket, owned by this link once handed over. */
  readonly socket: WebSocket
  /** Parsed trust list, shared across links. */
  readonly trusted: readonly TrustedKey[]
  /** Registry this link publishes into. */
  readonly registry: NodeRegistry
  /** Heartbeat budget, both enforced here and advertised in `welcome`. */
  readonly heartbeat: HeartbeatBudget
  /** Logger for handshake rejections and transitions. */
  readonly log: SigilLogger
  /** Clock, injectable for tests and for consistent timestamps. */
  readonly now: () => Date
  /**
   * Called once, after admission, to publish the live link.
   * @returns the link this one replaced, when the same `node_id` was online.
   */
  readonly onAttach: (nodeId: string, link: SigilLink) => SigilLink | undefined
  /** Called after an offline alias is admitted under a different node identity. */
  readonly onIdentityReplaced: (replacement: NodeReplacement) => void
  /**
   * Called once per admitted node, after `welcome` was sent and any link this
   * one replaced is closed.
   *
   * It is the only signal a host gets that a node is addressable again, so work
   * parked on an offline node resumes here rather than by polling the registry.
   */
  readonly onAdmitted?: (link: SigilLink) => void
  /** Called after the admitted node goes offline, to retract the live link. */
  readonly onDetach: (nodeId: string, link: SigilLink) => void
  /**
   * Called for every `notify` frame a ready link receives.
   *
   * A notice answers no request and carries no request id, so it can never settle
   * a pending call: it is delivered here instead, once, in arrival order. A
   * throw from this handler is logged rather than turned into a close — a notice
   * is information, and failing the link over it would lose the requests it does
   * answer.
   */
  readonly onNotify?: (link: SigilLink, notice: NodeNotice) => void
  /** Called once when the socket is closed, admitted or not. */
  readonly onClosed: (link: SigilLink) => void
}

/** One request, its relative deadline, and its optional per-request callbacks. */
export interface LinkRequestOptions {
  /** Relative budget for the node and for the local timer, in milliseconds. */
  readonly deadlineMs: number
  /** Caller cancellation from the tool execution. */
  readonly signal?: AbortSignal
  /** Receives each `event` frame for this request, in arrival order. */
  readonly onEvent?: (event: RequestEvent) => void
  /** Agent identity for attributed requests, leases and foreground shell ownership. */
  readonly agent?: string
  /** Audit label: which session issued the call. Never changes node behavior. */
  readonly session?: string
  /**
   * Authenticated node identity and workspace registration this call was
   * resolved against. The link refuses to write a call bound to another node.
   */
  readonly binding?: RequestBinding
}

/** Read one WebSocket payload as UTF-8 text. */
function toText(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

/**
 * The plugin's side of one node connection.
 *
 * One node link: the handshake state machine, the request/response correlation,
 * the heartbeat watchdog, and the online/offline transitions of one accepted
 * `/sigil` socket.
 *
 * The link owns exactly what a socket owns — its challenge nonce, its pending
 * requests, the generation of its registry record, and its own timers — and
 * nothing global. The plugin keeps the `node_id -> link` index, so a socket that
 * dies can only retract its own node: every registry mutation presents the
 * generation its admission returned, and a link that was already replaced can
 * no longer mark its successor offline or rewrite its `last_seen`.
 *
 * Liveness is proven, not assumed. A registry entry outlives its socket, and a
 * socket outlives a wedged peer, so the link pings on a timer and drops itself
 * once a ping has gone unanswered for the whole pong budget. The peer learns
 * both budgets in `welcome`, so the values are a negotiation, not a constant.
 *
 * Failure vocabulary is the close codes from the protocol contract: 4001 for a
 * rejected key or signature, 4002 for an incompatible version, 4003 for a
 * connection replaced by a newer one for the same `node_id`, 4006 for bytes that
 * are not a legal frame in this phase, 4007 for a name another online node
 * holds. A close reason is short and machine-irrelevant; the diagnostic detail
 * (which includes the full public key on a rejected handshake) goes to the log.
 */
export class SigilLink {
  readonly #options: SigilLinkOptions
  readonly #pending = new PendingRequests()
  readonly #lifetime = new AbortController()
  #phase: Phase = 'hello'
  #closing = false
  #attached = false
  #nodeId: string | undefined
  #generation: number | undefined
  #identity: NodeIdentity | undefined
  #publicKey: Buffer | undefined
  #payload: Buffer | undefined
  /** When the outstanding ping was sent; undefined while none is unanswered. */
  #pingSentAt: number | undefined
  #beatTimer: NodeJS.Timeout | undefined

  constructor(options: SigilLinkOptions) {
    this.#options = options
  }

  /** Registry identity of the admitted node, once the handshake completed. */
  get nodeId(): string | undefined {
    return this.#nodeId
  }

  /** Admission generation, distinct even when the same node reconnects. */
  get generation(): number | undefined {
    return this.#generation
  }

  /** Ends at retirement of this admission, not at admission of a replacement. */
  get lifetime(): AbortSignal {
    return this.#lifetime.signal
  }

  /** Whether this authenticated connection advertised an opt-in feature. */
  supports(capability: string): boolean {
    return this.#phase === 'ready' && this.#identity?.capabilities.includes(capability) === true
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
    socket.on('pong', () => {
      this.#onPong()
    })
    socket.on('close', () => {
      this.#onClose()
    })
    socket.on('error', (error) => {
      log.warn(`sigil: node link error: ${describeError(error)}`)
    })
  }

  /**
   * Send one request and wait for its single terminal answer.
   *
   * The caller owns the meaning of `Result`: the link returns exactly what the
   * node's `response.result` carried, or rejects with the node's own error code.
   * `params` is passed through as JSON, so a method payload is typed by its
   * generated interface rather than by this signature.
   *
   * @param method - wire method name, e.g. `node.ping`.
   * @param params - the method's parameters, serialised as JSON.
   * @param options - deadline, cancellation, event sink, and audit labels.
   * @returns the node's result, cast to the caller's declared shape.
   * @throws SigilError with the failure the wire already names.
   */
  async request<Result = unknown>(
    method: string,
    params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result> {
    const { deadlineMs, signal, onEvent, agent, session, binding } = options
    const checkDispatch = (): void => {
      if (this.#phase !== 'ready' || this.#nodeId === undefined) {
        throw new SigilError('node_offline', 'the node link is not established', {
          delivery: 'unsent',
        })
      }
      if (binding !== undefined && binding.node_id !== this.#nodeId) {
        throw new SigilError(
          'node_offline',
          `the node link is ${this.#nodeId}, but the call is bound to ${binding.node_id}`,
          { delivery: 'unsent' },
        )
      }
    }
    checkDispatch()
    const limit = isCommandControl(method) ? MAX_COMMAND_CONTROL : MAX_IN_FLIGHT_REQUESTS
    if (this.#pending.countFor(method) >= limit) {
      throw new SigilError('overloaded', `the node already has ${limit} requests in flight`, {
        delivery: 'unsent',
      })
    }
    // A call cancelled before it starts must never reach the wire: sending it and
    // then cancelling would let the node begin work it can no longer be stopped,
    // and would put `cancel` before `request` on the socket.
    if (signal?.aborted === true) {
      throw new SigilError('cancelled', `${method} was cancelled by the caller`, {
        delivery: 'unsent',
      })
    }
    const id = createUlid()
    const response = this.#pending.expect({
      id,
      method,
      deadlineMs,
      signal,
      onEvent,
      onCancel: (reason) => {
        this.#sendCancel(id, reason)
      },
    })
    try {
      // Re-check immediately before the frame is written: a call must never
      // land on a different node identity after it was resolved.
      checkDispatch()
      this.#send({
        type: 'request',
        id,
        method,
        params,
        deadline_ms: deadlineMs,
        ...(agent === undefined ? {} : { agent }),
        ...(session === undefined ? {} : { session }),
        ...(binding === undefined ? {} : { binding }),
      })
    } catch (error) {
      // The socket refused the frame, or the link no longer matches the bound
      // identity: this request never left, so it is unsent. Other outstanding
      // requests were already written, so they are post-send loss instead.
      const failure =
        error instanceof SigilError
          ? error
          : new SigilError('node_offline', 'the node link is not writable', {
              cause: error,
              delivery: 'unsent',
            })
      this.#pending.fail(id, failure)
      this.#pending.failAll(
        new SigilError('node_offline', 'the node link is not writable', {
          cause: error,
          delivery: 'sent',
        }),
      )
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The transport checks the response envelope; the RPC caller owns the method-specific result.
    return (await response) as Result
  }

  /**
   * Send one `node.ping` and wait for its single terminal answer.
   * @param deadlineMs - relative deadline for the node and for the local timer.
   * @param signal - caller cancellation from the tool execution.
   * @throws SigilError with the failure the wire already names.
   */
  async ping(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    await this.request(METHOD_NODE_PING, {}, { deadlineMs, signal })
  }

  /**
   * Retire this link because a newer authenticated connection for the same
   * `node_id` took over.
   *
   * The replacement owns the registry record from this instant, so this link
   * drops its attachment claim before closing: its own close event must not
   * mark the replacement offline, detach it from the plugin index, or touch its
   * timestamps. Requests still in flight here can never be answered on a link
   * the node has abandoned, so they fail now rather than at their deadlines.
   */
  replaced(): void {
    if (this.#phase === 'closed') return
    this.#attached = false
    this.#pending.failAll(
      new SigilError('node_offline', 'the node reconnected on a newer connection', {
        delivery: 'sent',
      }),
    )
    this.#closeWith(CLOSE_REPLACED, `node ${String(this.#nodeId)} connected again`)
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
        if (frame.type === 'event') {
          this.#onEvent(frame)
          return
        }
        if (frame.type === 'notify') {
          this.#onNotify(frame)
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
      const conflict = admission.reason === 'name_conflict'
      this.#options.log.warn(
        conflict
          ? `sigil: rejected handshake: node ${identity.node_id} asked for name ${identity.name}, which another online node holds`
          : `sigil: rejected handshake: node ${identity.node_id} asked for unaddressable name ${identity.name}`,
      )
      this.#closeWith(
        conflict ? CLOSE_NAME_CONFLICT : CLOSE_BAD_FRAME,
        conflict ? 'name already online' : 'invalid node name',
      )
      return
    }
    this.#generation = admission.generation
    this.#phase = 'ready'
    this.#attached = true
    const replaced = this.#options.onAttach(identity.node_id, this)
    this.#send({
      type: 'welcome',
      node_id: identity.node_id,
      protocol_version: PROTOCOL_VERSION,
      heartbeat: {
        ping_interval_ms: this.#options.heartbeat.pingIntervalMs,
        pong_timeout_ms: this.#options.heartbeat.pongTimeoutMs,
      },
    })
    if (admission.replacement !== undefined) {
      this.#options.onIdentityReplaced(admission.replacement)
    }
    // Arm the liveness watchdog only now: a peer that never answered the
    // handshake is bounded by the socket, not by the heartbeat budget.
    this.#beat()
    // The replacement is fully announced before the link it supersedes is
    // dropped, so the node never has a moment with no usable connection.
    replaced?.replaced()
    this.#options.log.info(`sigil: node ${identity.name} (${identity.node_id}) is online`)
    // Last: `welcome` is on the wire and any superseded link is gone, so a
    // listener may address this node immediately.
    this.#options.onAdmitted?.(this)
  }

  #onResponse(frame: NodeFrame): void {
    if (frame.type !== 'response') return
    const nodeId = this.#nodeId
    const generation = this.#generation
    if (nodeId !== undefined && generation !== undefined) {
      this.#options.registry.touch(nodeId, generation, this.#options.now())
    }
    const settled = this.#pending.settle(
      frame.id,
      frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error },
    )
    if (!settled) {
      this.#options.log.warn(`sigil: ignoring response for unknown request ${frame.id}`)
    }
  }

  /**
   * Forward one streaming fragment to the request that is still waiting.
   *
   * An event for an unknown id is late (the request already settled locally) or
   * was never issued; either way it is dropped, never a second settlement.
   */
  #onEvent(frame: RequestEvent): void {
    if (!this.#pending.emit(frame.id, frame)) {
      this.#options.log.warn(`sigil: ignoring event for unknown request ${frame.id}`)
    }
  }

  /**
   * Deliver one unsolicited notice to the owner, once.
   *
   * The frame is also a liveness signal — the node is talking — but it settles
   * nothing: there is no request id to settle with.
   */
  #onNotify(notice: NodeNotice): void {
    const nodeId = this.#nodeId
    const generation = this.#generation
    if (nodeId !== undefined && generation !== undefined) {
      this.#options.registry.touch(nodeId, generation, this.#options.now())
    }
    try {
      this.#options.onNotify?.(this, notice)
    } catch (error) {
      this.#options.log.warn(
        `sigil: node ${String(this.#nodeId)} notice ${notice.kind} could not be delivered: ${describeError(error)}`,
      )
    }
  }

  /**
   * Tell the node to stop working on a request this side gave up on.
   *
   * The caller has already settled with `timeout` or `cancelled`; the cancel is
   * best effort because the socket may be unwritable, and it is never repeated.
   */
  #sendCancel(id: string, reason: CancelReason): void {
    try {
      this.#send({ type: 'cancel', id, reason })
    } catch (error) {
      this.#options.log.warn(`sigil: couldn't cancel request ${id}: ${describeError(error)}`)
    }
  }

  /**
   * One watchdog step: ping while nothing is outstanding, and give up once the
   * outstanding ping has gone unanswered for the whole pong budget.
   *
   * At most one ping is ever unanswered, so a peer that ignores pings cannot
   * accumulate them, and detection is measured from the ping rather than from
   * an arbitrary tick.
   */
  #beat(): void {
    const { pingIntervalMs, pongTimeoutMs } = this.#options.heartbeat
    const sentAt = this.#pingSentAt
    if (sentAt !== undefined) {
      const elapsed = Date.now() - sentAt
      if (elapsed >= pongTimeoutMs) {
        this.#heartbeatLost(elapsed)
        return
      }
      this.#scheduleBeat(pongTimeoutMs - elapsed)
      return
    }
    this.#pingSentAt = Date.now()
    try {
      this.#options.socket.ping()
    } catch (error) {
      this.#options.log.warn(`sigil: couldn't ping node: ${describeError(error)}`)
      this.#heartbeatLost(0)
      return
    }
    this.#scheduleBeat(Math.min(pingIntervalMs, pongTimeoutMs))
  }

  /** Arm the next watchdog step; a pong re-arms it at the ping interval. */
  #scheduleBeat(delayMs: number): void {
    clearTimeout(this.#beatTimer)
    this.#beatTimer = setTimeout(
      () => {
        this.#beat()
      },
      Math.max(delayMs, 0),
    )
    this.#beatTimer.unref()
  }

  /** A pong is the node's proof of life; it also refreshes registry metadata. */
  #onPong(): void {
    if (this.#phase !== 'ready') return
    this.#pingSentAt = undefined
    this.#scheduleBeat(this.#options.heartbeat.pingIntervalMs)
    const nodeId = this.#nodeId
    const generation = this.#generation
    if (nodeId !== undefined && generation !== undefined) {
      this.#options.registry.touch(nodeId, generation, this.#options.now())
    }
  }

  /**
   * Drop a link whose peer no longer answers pings.
   *
   * The transport is terminated rather than closed: a silent peer cannot finish
   * a close handshake, and termination surfaces at the node as an abnormal
   * closure, which is exactly the transient loss a reconnecting node retries.
   */
  #heartbeatLost(elapsedMs: number): void {
    this.#clearBeat()
    this.#options.log.warn(
      `sigil: node ${String(this.#nodeId)} answered no ping for ${elapsedMs}ms; dropping the link`,
    )
    this.#pending.failAll(
      new SigilError('node_offline', 'the node stopped answering heartbeat pings', {
        delivery: 'sent',
      }),
    )
    this.#phase = 'closed'
    this.#lifetime.abort()
    this.#options.socket.terminate()
  }

  /** Stop the watchdog. Terminal transitions all call this; it is idempotent. */
  #clearBeat(): void {
    clearTimeout(this.#beatTimer)
    this.#beatTimer = undefined
    this.#pingSentAt = undefined
  }

  /** Idempotent teardown of an admitted node. */
  #onClose(): void {
    this.#phase = 'closed'
    this.#clearBeat()
    this.#pending.failAll(
      new SigilError('node_offline', 'the node disconnected', { delivery: 'sent' }),
    )
    this.#lifetime.abort()
    this.#options.onClosed(this)
    if (!this.#attached) return
    this.#attached = false
    const nodeId = this.#nodeId
    const generation = this.#generation
    if (nodeId === undefined || generation === undefined) return
    this.#options.registry.markOffline(nodeId, generation, this.#options.now())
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
    this.#clearBeat()
    this.#pending.failAll(
      new SigilError('node_offline', 'the node link closed', { delivery: 'sent' }),
    )
    this.#lifetime.abort()
    if (detail !== undefined) this.#options.log.warn(`sigil: closing ${code}: ${detail}`)
    const reason = closeReason(code)
    try {
      this.#options.socket.close(code, reason)
    } catch {
      this.#options.socket.terminate()
    }
  }
}
