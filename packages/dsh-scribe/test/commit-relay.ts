import { connect, createServer } from 'node:net'

import type { Socket } from 'node:net'

/** A loopback-only test relay that drops one PostgreSQL COMMIT acknowledgement after observing it. */
export async function commitRelay(target: URL) {
  const sockets = new Set<Socket>()
  let armed = false
  let dropped = false
  const listener = createServer((client) => {
    // The relay is deliberately unencrypted; it is only used against a private lab database.
    const upstream = connect(Number(target.port || 5432), target.hostname.replace(/^\[|\]$/gu, ''))
    sockets.add(client)
    sockets.add(upstream)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.once('close', () => {
      sockets.delete(client)
      upstream.destroy()
    })
    upstream.once('close', () => {
      sockets.delete(upstream)
      client.destroy()
    })
    client.pipe(upstream)
    let pending = Buffer.alloc(0)
    upstream.on('data', (data) => {
      if (!armed) {
        client.write(data)
        return
      }
      pending = pending.length === 0 ? data : Buffer.concat([pending, data])
      while (pending.length >= 5) {
        const length = 1 + pending.readUInt32BE(1)
        if (pending.length < length) break
        const frame = pending.subarray(0, length)
        pending = pending.subarray(length)
        // PostgreSQL backend CommandComplete carries one C string after its length.
        if (frame[0] === 0x43 && frame.toString('utf8', 5) === 'COMMIT\0') {
          dropped = true
          armed = false
          upstream.destroy()
          client.destroy()
          return
        }
        client.write(frame)
      }
    })
  })
  const listening = Promise.withResolvers<void>()
  listener.once('error', listening.reject)
  listener.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = listener.address()
  if (address === null || typeof address === 'string')
    throw new Error('Commit relay did not bind a TCP address')
  const proxied = new URL(target)
  proxied.hostname = '127.0.0.1'
  proxied.port = String(address.port)
  proxied.searchParams.set('sslmode', 'disable')
  proxied.searchParams.delete('sslnegotiation')
  return {
    url: proxied,
    arm() {
      armed = true
    },
    get dropped() {
      return dropped
    },
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy()
      const closed = Promise.withResolvers<void>()
      listener.close((error) => (error ? closed.reject(error) : closed.resolve()))
      await closed.promise
    },
  }
}
