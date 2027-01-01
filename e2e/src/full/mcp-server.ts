// The catalog has 36 document lines (two headers and 34 tools); the real-model
// run reads a 34-line window, then copies its next_selector to reach the tail.
import fs from 'node:fs'

interface Message {
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: {
    readonly protocolVersion?: unknown
  }
}

const tools = Array.from({ length: 34 }, (_, index) => ({
  name: `tool-${String(index + 1).padStart(2, '0')}`,
  description: `Synthetic tool ${index + 1}`,
  inputSchema: { type: 'object', properties: {} },
}))

const resources = [{ uri: 'memo://full', name: 'full memo', mimeType: 'text/plain' }]
const resourceText = Array.from(
  { length: 301 },
  (_, index) => `full memo ${String(index + 1).padStart(3, '0')}`,
).join('\n')

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function handle(message: Message): void {
  if (message.id === undefined) return
  switch (message.method) {
    case 'initialize':
      send({
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false, subscribe: false },
          },
          serverInfo: { name: 'full-mcp', version: '1.0.0' },
        },
      })
      return
    case 'ping':
      send({ id: message.id, result: {} })
      return
    case 'tools/list':
      send({ id: message.id, result: { tools } })
      return
    case 'resources/list':
      send({ id: message.id, result: { resources } })
      return
    case 'resources/templates/list':
      send({ id: message.id, result: { resourceTemplates: [] } })
      return
    case 'resources/read':
      send({
        id: message.id,
        result: {
          contents: [{ uri: 'memo://full', mimeType: 'text/plain', text: resourceText }],
        },
      })
      return
    default:
      send({
        id: message.id,
        error: { code: -32601, message: `method not found: ${String(message.method)}` },
      })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Trusted local JSON-RPC frame; the handler narrows every field it reads.
      handle(JSON.parse(line) as Message)
    } catch (error) {
      fs.writeSync(2, `${String(error)}\n`)
    }
  }
})
process.stdin.on('end', () => process.exit(0))
