// Minimal MCP stdio server for the field-tool E2E harness.
//
// Newline-delimited JSON-RPC over stdin/stdout, which is what the MCP SDK
// client in weaved speaks. It exposes two tools (`echo`, and `bulk` whose answer
// crosses the inline budget), one text resource and one binary resource; every
// message it sees is appended to the trace file so a scenario can assert what
// actually crossed the pipe.
import fs from 'node:fs'

const trace = process.argv[2] ?? process.env.E2E_MCP_TRACE

function record(entry: Record<string, unknown>): void {
  if (trace !== undefined) fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

const TOOLS: readonly Record<string, unknown>[] = [
  {
    name: 'echo',
    description: 'Echo the text back',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'bulk',
    description: 'Return more text than one inline budget holds',
    inputSchema: { type: 'object', properties: {} },
  },
]

const RESOURCES: readonly Record<string, unknown>[] = [
  { uri: 'memo://text', name: 'memo text', mimeType: 'text/plain' },
  { uri: 'memo://blob', name: 'memo blob', mimeType: 'image/png' },
]

interface ResourceRead {
  readonly contents: readonly Record<string, string>[]
}

const READS: Readonly<Record<string, ResourceRead>> = {
  'memo://text': {
    contents: [{ uri: 'memo://text', mimeType: 'text/plain', text: 'memo 内容 ok' }],
  },
  'memo://blob': {
    contents: [{ uri: 'memo://blob', mimeType: 'image/png', blob: 'iVBORw0KGgoAAAANSUhEUg==' }],
  },
}

interface Message {
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: {
    readonly protocolVersion?: unknown
    readonly name?: unknown
    readonly arguments?: Record<string, unknown>
    readonly uri?: unknown
  }
}

function handle(message: Message): void {
  record({ direction: 'in', message })
  if (message.id === undefined) return // a notification; nothing to answer
  const { id, method, params } = message
  const reply = (result: unknown): void => send({ id, result })
  const fail = (code: number, text: string): void => send({ id, error: { code, message: text } })

  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false, subscribe: false },
        },
        serverInfo: { name: 'e2e-mcp', version: '1.0.0' },
      })
      return
    case 'ping':
      reply({})
      return
    case 'tools/list':
      reply({ tools: TOOLS })
      return
    case 'tools/call': {
      const args = params?.arguments ?? {}
      if (params?.name === 'echo') {
        const text = typeof args.text === 'string' ? args.text : ''
        reply({ content: [{ type: 'text', text: `echo: ${text}` }] })
        return
      }
      if (params?.name === 'bulk') {
        const lines = Array.from(
          { length: 2_000 },
          (_, index) => `bulk line ${String(index).padStart(4, '0')}`,
        )
        reply({ content: [{ type: 'text', text: `${lines.join('\n')}\n` }] })
        return
      }
      fail(-32602, `unknown tool ${String(params?.name)}`)
      return
    }
    case 'resources/list':
      reply({ resources: RESOURCES })
      return
    case 'resources/templates/list':
      reply({ resourceTemplates: [] })
      return
    case 'resources/read': {
      const uri = typeof params?.uri === 'string' ? params.uri : undefined
      const read = uri === undefined ? undefined : READS[uri]
      if (read === undefined) {
        fail(-32602, `unknown resource ${String(params?.uri)}`)
        return
      }
      reply(read)
      return
    }
    case 'prompts/list':
      reply({ prompts: [] })
      return
    default:
      fail(-32601, `method not found: ${String(method)}`)
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    try {
      handle(JSON.parse(line) as Message)
    } catch (error) {
      record({ direction: 'decode-error', detail: String(error), line })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
