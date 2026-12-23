import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'

import { ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { object, shape } from 'e2e/harness/arguments'

import type { Shape } from 'e2e/harness/arguments'

export const fields = ['issues', 'limitations', 'suggestions']
const text = { type: 'string', minLength: 1, maxLength: 500 }
const tool = {
  name: 'blame',
  description:
    'Brief runtime issues, harness limitations and actionable suggestions. Say none where appropriate.',
  inputSchema: {
    type: 'object' as const,
    required: fields,
    additionalProperties: false,
    properties: Object.fromEntries(fields.map((name) => [name, text])),
  },
}

export function valid(
  args: unknown,
): args is Record<'issues' | 'limitations' | 'suggestions', string> {
  return (
    object(args) &&
    Object.keys(args).length === fields.length &&
    fields.every((name) => {
      const value = args[name]
      return typeof value === 'string' && value.trim().length > 0 && value.length <= text.maxLength
    })
  )
}

export interface ReceiverCall {
  receipt: string
  rpcId: string | number
  arguments: Shape
  result: 'BLAME_OK' | 'rejected'
  elapsedMs: number
}

export interface Receiver {
  readonly socketPath: string
  calls(): ReceiverCall[]
  close(): Promise<void>
}

// Use the SDK's request handlers rather than registerTool's pre-validation:
// even an empty or misspelled report needs a receipt for failure attribution.
function feedbackServer(recorded: ReceiverCall[]) {
  const server = new Server({ name: 'blame', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler('tools/list', () => ({ tools: [tool] }))
  server.setRequestHandler('tools/call', ({ params }, { mcpReq }) => {
    if (recorded.length >= 256)
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Feedback limit reached')
    const started = performance.now()
    const accepted = params.name === tool.name && valid(params.arguments)
    // RPC IDs restart on reconnect. Only a host-issued receipt links this
    // observation to the matching dsh response, including rejected calls.
    const receipt = randomUUID()
    recorded.push({
      receipt,
      rpcId: mcpReq.id,
      arguments: shape(params.arguments),
      result: accepted ? 'BLAME_OK' : 'rejected',
      elapsedMs: performance.now() - started,
    })
    if (!accepted)
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Expected blame with issues, limitations and suggestions (1-500 characters each). receipt=${receipt}`,
      )
    return { content: [{ type: 'text', text: `BLAME_OK receipt=${receipt}` }] }
  })
  return server
}

export async function serveReceiver(socketPath: string): Promise<Receiver> {
  const recorded: ReceiverCall[] = []
  const connections = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    serveStdio(() => feedbackServer(recorded), {
      transport: new StdioServerTransport(socket, socket, { maxBufferSize: 16_384 }),
      onerror: () => socket.destroy(),
    })
  })
  server.maxConnections = 32
  async function close() {
    for (const socket of connections) socket.destroy()
    if (!server.listening) return
    const stopped = once(server, 'close')
    server.close()
    await stopped
  }
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    fs.chmodSync(socketPath, 0o600)
  } catch (error) {
    await close()
    throw error
  }
  return {
    socketPath,
    calls: () => recorded.slice(),
    close,
  }
}
