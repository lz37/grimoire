/**
 * Test harness around the real transport, shipped as the `sigil/testing` entry.
 *
 * Nothing here mocks the protocol: `connectFakeNode` is a real `ws` client that
 * performs the real handshake with a real Ed25519 signature, and
 * `startSigil` serves real `SigilLink` instances over a real socket. That is
 * deliberate — takeover, the heartbeat watchdog, and the pending-request
 * failures are all decided by event ordering, so a fake socket would test the
 * mock instead of the code.
 *
 * It lives in the package rather than in this repository's test tree because a
 * consumer of the link — the dsh plugin, for one — has to drive the same real
 * transport, and a second hand-written client would be a second interpretation
 * of the protocol. The `./testing` export keeps that helper out of the
 * production entry point.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { SigilLogger } from '#sigil/logger'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { encodeBase64, formatPublicKey } from '#sigil/sigil/auth'
import { SigilLink, type HeartbeatBudget, type SigilLinkOptions } from '#sigil/sigil/link'
import {
  PROTOCOL_VERSION,
  type Cancel,
  type Hello,
  type Request,
  type SigilToWeaved,
  type WeavedToSigil,
  type Welcome,
} from '#sigil/protocol.gen'
import { NodeRegistry } from '#sigil/sigil/registry'

/** One Ed25519 identity in both wire forms. */
export interface KeyMaterial {
  readonly raw: Buffer
  /** `ed25519:<64 lowercase hex>`, the form the trust list stores. */
  readonly publicKey: string
  readonly privateKey: KeyObject
}

/** Generate a fresh Ed25519 identity. */
export function keypair(): KeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  const raw = Buffer.from(der.subarray(der.length - 32))
  return { raw, publicKey: formatPublicKey(raw), privateKey }
}

/** Read one WebSocket payload as UTF-8 text, whatever shape `ws` delivered. */
function readText(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

/** One captured log line, kept so tests can assert on diagnostics. */
export interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly message: string
}

/** A logger that records instead of printing. */
export function recordingLogger(lines: LogLine[]): SigilLogger {
  const at = (level: LogLine['level']) => {
    return (message?: unknown): void => {
      lines.push({ level, message: String(message) })
    }
  }
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  }
}

/** Options for one fake weaved process. */
export interface FakeNodeOptions {
  readonly url: string
  readonly keys: KeyMaterial
  readonly nodeId?: string
  readonly name?: string
  /** Notes the node publishes in `hello`; omitted means it has none. */
  readonly description?: string
  /** Machine grouping the node publishes in `hello`; omitted means it has none. */
  readonly machine?: string
  /** Advertised key, defaulting to the identity's own public key. */
  readonly pubkey?: string
  /** Bytes to sign instead of the real auth payload, to fail possession. */
  readonly signedPayload?: (payload: Buffer, nonce: Buffer) => Buffer
  /** Whether the client answers WebSocket pings; `ws` pongs by default. */
  readonly autoPong?: boolean
  /** Handler for each application `request`; the default answers `ok`. */
  readonly answer?: (request: Request) => void
}

/** The client half of the protocol, as a test can observe it. */
export interface FakeNode {
  readonly socket: WebSocket
  readonly nodeId: string
  readonly name: string
  /** Resolves with the first `welcome`; stays pending if the handshake is refused. */
  readonly welcome: Promise<Welcome>
  /** Resolves with the close the server or the client caused. */
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>
  /** Every `request` frame the node received, in order. */
  readonly requests: Request[]
  /** Every `cancel` frame the node received, in order. */
  readonly cancels: Cancel[]
  /** Send one frame as the node: the hook for events and crafted responses. */
  send(frame: WeavedToSigil): void
  /** How many WebSocket pings the node has received. */
  readonly pongs: () => number
  close(): void
}

/** Connect one fake node and run its side of the handshake. */
export function connectFakeNode(options: FakeNodeOptions): FakeNode {
  const nodeId = options.nodeId ?? 'node-1'
  const name = options.name ?? 'alpha'
  const requests: Request[] = []
  const cancels: Cancel[] = []
  const welcome = Promise.withResolvers<Welcome>()
  const closed = Promise.withResolvers<{ code: number; reason: string }>()
  const socket = new WebSocket(options.url, { autoPong: options.autoPong ?? true })
  let pongs = 0
  const hello: Hello = {
    type: 'hello',
    protocol_version: PROTOCOL_VERSION,
    node_id: nodeId,
    name,
    pubkey: options.pubkey ?? options.keys.publicKey,
    os: 'linux',
    arch: 'x86_64',
    shells: { bash: { available: true, path: '/bin/bash' } },
    capabilities: ['node.ping'],
    description: options.description ?? '',
    machine: options.machine ?? '',
  }
  socket.on('open', () => {
    socket.send(JSON.stringify(hello))
  })
  socket.on('ping', () => {
    pongs += 1
  })
  socket.on('message', (data) => {
    // The peer parses the frames the contract defines, then narrows on `type`.
    const frame = JSON.parse(readText(data)) as SigilToWeaved
    switch (frame.type) {
      case 'challenge': {
        const nonce = Buffer.from(frame.nonce, 'base64')
        // Composed here rather than through the implementation's helper: this is
        // the peer, and the peer signs the contract, not our own helper.
        const payload = Buffer.concat([
          nonce,
          Buffer.from(nodeId, 'utf8'),
          Buffer.from(PROTOCOL_VERSION, 'utf8'),
        ])
        const signed =
          options.signedPayload?.(payload, nonce) ?? sign(null, payload, options.keys.privateKey)
        socket.send(JSON.stringify({ type: 'auth', signature: encodeBase64(signed) }))
        return
      }
      case 'welcome':
        welcome.resolve(frame)
        return
      case 'request':
        requests.push(frame)
        if (options.answer === undefined) {
          socket.send(JSON.stringify({ type: 'response', id: frame.id, ok: true, result: {} }))
        } else {
          options.answer(frame)
        }
        return
      case 'cancel':
        cancels.push(frame)
        return
      default:
        return
    }
  })
  socket.on('close', (code, reason) => {
    closed.resolve({ code, reason: reason.toString('utf8') })
  })
  socket.on('error', () => {
    // The close event carries the outcome a test asserts on.
  })
  return {
    socket,
    nodeId,
    name,
    welcome: welcome.promise,
    closed: closed.promise,
    requests,
    cancels,
    send: (frame) => socket.send(JSON.stringify(frame)),
    pongs: () => pongs,
    close: () => socket.close(),
  }
}

/** A sigil endpoint serving real links. */
export interface SigilHarness {
  readonly url: string
  readonly registry: NodeRegistry
  /** Live links, exactly as the plugin indexes them. */
  readonly links: Map<string, SigilLink>
  readonly logs: LogLine[]
  /** Server-side links still owning a socket, admitted or handshaking. */
  acceptedCount(): number
  close(): Promise<void>
}

/** Everything one harness needs to serve links. */
export interface SigilHarnessOptions {
  readonly trusted: SigilLinkOptions['trusted']
  readonly heartbeat: HeartbeatBudget
  readonly now?: () => Date
  /** Receives every notice an admitted link delivers, as a host would. */
  readonly onNotify?: SigilLinkOptions['onNotify']
}

/** Start a real HTTP + WebSocket server wired the way the plugin wires it. */
export async function startSigil(options: SigilHarnessOptions): Promise<SigilHarness> {
  const registry = new NodeRegistry()
  const links = new Map<string, SigilLink>()
  const accepted = new Set<SigilLink>()
  const logs: LogLine[] = []
  const log = recordingLogger(logs)
  const now = options.now ?? ((): Date => new Date())
  const server = createServer()
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1 << 20 })
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (websocket) => {
      const link = new SigilLink({
        socket: websocket,
        trusted: options.trusted,
        registry,
        heartbeat: options.heartbeat,
        log,
        now,
        onAttach: (nodeId, attached) => {
          const previous = links.get(nodeId)
          links.set(nodeId, attached)
          return previous
        },
        onIdentityReplaced: () => {},
        onDetach: (nodeId, detached) => {
          if (links.get(nodeId) === detached) links.delete(nodeId)
        },
        onNotify: options.onNotify,
        onClosed: (closed) => {
          accepted.delete(closed)
        },
      })
      accepted.add(link)
      link.start()
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address() as AddressInfo
  return {
    url: `ws://127.0.0.1:${address.port}/sigil`,
    registry,
    links,
    logs,
    acceptedCount: () => accepted.size,
    async close() {
      await Promise.allSettled([...accepted].map((link) => link.shutdown()))
      const wssClosed = Promise.withResolvers<void>()
      wss.close(() => {
        wssClosed.resolve()
      })
      await wssClosed.promise
      const serverClosed = Promise.withResolvers<void>()
      server.close(() => {
        serverClosed.resolve()
      })
      await serverClosed.promise
    },
  }
}

/**
 * Wait until a condition holds, polling the real timers the code under test uses.
 * @param predicate - the condition to reach.
 * @param timeoutMs - how long to wait before failing the test.
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached before the timeout')
    await sleep(5)
  }
}

/** Sleep in real time; the heartbeat watchdog is driven by real timers. */
export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}
