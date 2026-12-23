import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { Client } from '@modelcontextprotocol/client'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { serveReceiver } from './blame.ts'

import type { TestContext } from 'node:test'

/** Exercise both SDKs over the same byte stream the sandbox's stdio relay uses. */
export async function feedbackClient(t: TestContext, mode: 'auto' | 'legacy' = 'auto') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-receiver-'))
  const peer = await serveReceiver(path.join(dir, 'blame.sock'))
  const client = new Client(
    { name: 'benchmark-test', version: '1' },
    { versionNegotiation: { mode } },
  )
  const socket = net.connect(peer.socketPath)
  t.after(async () => {
    await client.close()
    socket.destroy()
    await peer.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await once(socket, 'connect')
  // The SDK's stdio stream adapter is duplex; StdioClientTransport would
  // instead spawn a subprocess and cannot attach to an existing socket.
  await client.connect(new StdioServerTransport(socket, socket), { timeout: 3000 })
  return { dir, peer, client }
}
