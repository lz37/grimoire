import net from 'node:net'

import { sleep } from './wait.ts'

/**
 * Whether anything already listens on `port`. Both suites use fixed loopback
 * ports, so an occupied port is a refusal to start rather than a retry.
 */
export function isListening(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const socket = net.connect({ port, host: '127.0.0.1' })
  socket.setTimeout(300)
  socket.on('connect', () => {
    socket.destroy()
    resolve(true)
  })
  socket.on('timeout', () => {
    socket.destroy()
    resolve(false)
  })
  socket.on('error', () => resolve(false))
  return promise
}

/** Wait until `port` accepts a connection. */
export async function waitPort(port: number, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- Poll the listener before the next backoff.
    if (await isListening(port)) return
    // oxlint-disable-next-line no-await-in-loop -- Back off before the next listener probe.
    await sleep(100)
  }
  throw new Error(`${label} never listened on ${port}`)
}
