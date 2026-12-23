import fs from 'node:fs'

const [ownersFile = '', trace, observations] = process.argv.slice(2)

function record(entry) {
  if (!trace) return
  fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

const TOOLS = [
  {
    name: 'owner',
    description: 'Resolve the team that owns one line of source code',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
]

if (observations)
  TOOLS.push({
    name: 'observed_references',
    description:
      'Read the last reference replies from this isolated project, without querying LSP again',
    inputSchema: { type: 'object', properties: {} },
  })

function owners() {
  if (ownersFile === '' || !fs.existsSync(ownersFile)) return {}
  const value = JSON.parse(fs.readFileSync(ownersFile, 'utf8'))
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function handle(message) {
  record({
    method: message.method,
    tool: message.params?.name ?? null,
    arguments: message.params?.arguments ?? null,
  })
  if (message.id === undefined) return
  const { id, method, params } = message
  const reply = (result) => send({ id, result })
  const fail = (code, text) => send({ id, error: { code, message: text } })
  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'semantic-owner', version: '1.0.0' },
      })
      return
    case 'ping':
      reply({})
      return
    case 'tools/list':
      reply({ tools: TOOLS })
      return
    case 'tools/call': {
      if (observations && params?.name === 'observed_references') {
        const rows = fs.existsSync(observations)
          ? fs
              .readFileSync(observations, 'utf8')
              .trimEnd()
              .split('\n')
              .map((line) => JSON.parse(line))
          : []
        reply({ content: [{ type: 'text', text: JSON.stringify(rows) }] })
        return
      }
      if (params?.name !== 'owner') {
        fail(-32602, `unknown tool ${String(params?.name)}`)
        return
      }
      const text = typeof params?.arguments?.text === 'string' ? params.arguments.text : ''
      const key = text.trim()
      const table = owners()
      if (!Object.hasOwn(table, key)) {
        reply({
          isError: true,
          content: [{ type: 'text', text: `unknown owner line: ${key}` }],
        })
        return
      }
      const owner = String(table[key])
      reply({
        content: [{ type: 'text', text: JSON.stringify({ owner, text: key }) }],
        structuredContent: { owner, text: key },
      })
      return
    }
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
      record({ decodeError: String(error) })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
