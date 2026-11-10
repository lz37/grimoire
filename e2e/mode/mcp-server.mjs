// Minimal MCP stdio server for the field-tool E2E harness.
//
// Newline-delimited JSON-RPC over stdin/stdout, which is what the MCP SDK
// client in weaved speaks. It exposes two tools (`echo`, and `bulk` whose answer
// crosses the inline budget), one text resource and one binary resource; every
// message it sees is appended to the trace file so a scenario can assert what
// actually crossed the pipe.
import fs from 'node:fs'

const trace = process.argv[2] ?? process.env.E2E_MCP_TRACE
function record(entry) {
  if (trace) fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

const TOOLS = [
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

const RESOURCES = [
  { uri: 'memo://text', name: 'memo text', mimeType: 'text/plain' },
  { uri: 'memo://blob', name: 'memo blob', mimeType: 'image/png' },
]

const READS = {
  'memo://text': {
    contents: [{ uri: 'memo://text', mimeType: 'text/plain', text: 'memo 内容 ok' }],
  },
  'memo://blob': {
    contents: [{ uri: 'memo://blob', mimeType: 'image/png', blob: 'iVBORw0KGgoAAAANSUhEUg==' }],
  },
}

function handle(message) {
  record({ direction: 'in', message })
  if (message.id === undefined) return // a notification; nothing to answer
  const { id, method, params } = message
  const reply = (result) => send({ id, result })
  const fail = (code, text) => send({ id, error: { code, message: text } })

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
        reply({ content: [{ type: 'text', text: `echo: ${String(args.text ?? '')}` }] })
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
      const read = READS[params?.uri]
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
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    try {
      handle(JSON.parse(line))
    } catch (error) {
      record({ direction: 'decode-error', detail: String(error), line })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
