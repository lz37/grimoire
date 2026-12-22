import net from 'node:net'

import type { Socket } from 'node:net'

/** Counters showing the same node link crossed this relay on every boot. */
export interface RelayStats {
  readonly accepted: number
  readonly bridged: number
  readonly active: number
  readonly pending: number
}

/**
 * A loopback TCP relay in front of dsh's WebSocket endpoint.
 *
 * While the gate is closed, a reconnecting node's TCP connection is accepted
 * and held (not forwarded), so the node process stays alive and its next
 * connection opens immediately when the gate reopens against a fresh host.
 * Closing the gate destroys every live bridge without closing the node.
 */
export interface GatingRelay {
  readonly port: number
  open(targetPort: number): void
  close(): void
  stop(): Promise<void>
  stats(): RelayStats
}

/** Start a relay on an OS-assigned loopback port, initially closed. */
export async function startRelay(): Promise<GatingRelay> {
  let gateOpen = false
  let targetPort: number | undefined
  let accepted = 0
  let bridged = 0
  let stopped = false
  const pending = new Set<Socket>()
  const pairs = new Set<{ readonly client: Socket; readonly upstream: Socket }>()

  const destroyPair = (pair: { readonly client: Socket; readonly upstream: Socket }): void => {
    pairs.delete(pair)
    pair.client.destroy()
    pair.upstream.destroy()
  }

  const attach = (client: Socket, port: number): void => {
    if (stopped) {
      client.destroy()
      return
    }
    pending.delete(client)
    const upstream = net.connect({ host: '127.0.0.1', port })
    const pair = { client, upstream }
    pairs.add(pair)
    bridged += 1
    const teardown = (): void => {
      if (!pairs.has(pair)) return
      destroyPair(pair)
    }
    client.once('close', teardown)
    client.once('error', teardown)
    upstream.once('close', teardown)
    upstream.once('error', teardown)
    upstream.once('connect', () => {
      if (stopped || !pairs.has(pair)) {
        teardown()
        return
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })
  }

  const server = net.createServer((socket) => {
    accepted += 1
    socket.on('error', () => {})
    if (stopped) {
      socket.destroy()
      return
    }
    if (!gateOpen || targetPort === undefined) {
      pending.add(socket)
      socket.once('close', () => pending.delete(socket))
      return
    }
    attach(socket, targetPort)
  })

  const listening = Promise.withResolvers<void>()
  const onError = (error: Error): void => {
    server.off('listening', onListening)
    listening.reject(error)
  }
  const onListening = (): void => {
    server.off('error', onError)
    listening.resolve()
  }
  server.once('error', onError)
  server.once('listening', onListening)
  server.listen(0, '127.0.0.1')
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('relay did not expose a TCP address')
  }
  const port = address.port

  return {
    port,
    open(nextTarget: number) {
      if (stopped) return
      targetPort = nextTarget
      gateOpen = true
      for (const client of pending) attach(client, nextTarget)
    },
    close() {
      gateOpen = false
      for (const pair of pairs) destroyPair(pair)
    },
    stop() {
      stopped = true
      gateOpen = false
      for (const pair of pairs) destroyPair(pair)
      for (const client of pending) client.destroy()
      pending.clear()
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      return closed.promise
    },
    stats() {
      return { accepted, bridged, active: pairs.size, pending: pending.size }
    },
  }
}
