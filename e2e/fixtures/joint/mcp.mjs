import fs from 'node:fs'

const trace = process.argv[2]
const marker = process.argv[3] ?? 'mcp'

function scribeKeys() {
  return Object.keys(process.env).filter((name) => name.startsWith('SCRIBE_')).length
}

function record(entry) {
  if (trace === undefined) return
  fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

const TOOLS = [
  {
    name: 'env',
    description: 'Report this process identity and workspace environment',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'echo',
    description: 'Echo text with process identity',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
]

function environmentFacts() {
  return {
    pid: process.pid,
    env: process.env.JOINT_ENV ?? 'unset',
    cwd: process.cwd(),
    scribe: scribeKeys(),
  }
}

function handle(message) {
  if (message.id === undefined) return
  const { id, method, params } = message
  const reply = (result) => send({ id, result })
  const fail = (code, text) => send({ id, error: { code, message: text } })
  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'e2e-joint-mcp', version: '1.0.0' },
      })
      record({ event: 'initialize', marker, ...environmentFacts() })
      return
    case 'ping':
      reply({})
      return
    case 'tools/list':
      reply({ tools: TOOLS })
      return
    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments ?? {}
      const facts = environmentFacts()
      if (name === 'env') {
        reply({
          content: [
            {
              type: 'text',
              text: `mcp pid=${facts.pid} env=${facts.env} scribe=${facts.scribe}`,
            },
          ],
        })
        return
      }
      if (name === 'echo') {
        reply({
          content: [
            {
              type: 'text',
              text: `echo: ${String(args.text ?? '')} env=${facts.env} pid=${facts.pid}`,
            },
          ],
        })
        return
      }
      fail(-32602, `unknown tool ${String(name)}`)
      return
    }
    case 'resources/list':
      reply({ resources: [] })
      return
    case 'resources/templates/list':
      reply({ resourceTemplates: [] })
      return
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
      record({ event: 'decode-error', detail: String(error), line })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
