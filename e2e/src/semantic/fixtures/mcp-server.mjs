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
      properties: {
        text: { type: 'string' },
        request_id: { type: 'string' },
        batch: { type: 'string' },
        total: { type: 'number' },
      },
      required: ['text'],
    },
  },
  {
    name: 'large',
    description: 'Return a large structured answer to exercise program data before spill',
    inputSchema: {
      type: 'object',
      properties: { size: { type: 'number' } },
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

const orderedBatches = new Map()

function ownerResult(key, owner, args) {
  const requestId = typeof args?.request_id === 'string' ? args.request_id : undefined
  const batch = typeof args?.batch === 'string' ? args.batch : undefined
  return {
    content: [{ type: 'text', text: JSON.stringify({ owner, text: key }) }],
    structuredContent: {
      owner,
      text: key,
      ...(requestId === undefined ? {} : { request_id: requestId }),
      ...(batch === undefined ? {} : { batch }),
    },
  }
}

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
      if (params?.name === 'large') {
        const size =
          typeof params?.arguments?.size === 'number' && params.arguments.size > 0
            ? Math.floor(params.arguments.size)
            : 70000
        const marker = 'large-ok'
        reply({
          content: [{ type: 'text', text: 'x'.repeat(size) }],
          structuredContent: { marker, data: 'y'.repeat(size) },
        })
        return
      }
      if (params?.name !== 'owner') {
        fail(-32602, `unknown tool ${String(params?.name)}`)
        return
      }
      const args = params?.arguments ?? {}
      const text = typeof args?.text === 'string' ? args.text : ''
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
      const batch = typeof args?.batch === 'string' ? args.batch : undefined
      const total =
        typeof args?.total === 'number' && Number.isInteger(args.total) && args.total > 1
          ? args.total
          : undefined
      if (batch !== undefined && total !== undefined) {
        const pending = orderedBatches.get(batch) ?? []
        pending.push({ id: message.id, args, result: ownerResult(key, owner, args) })
        orderedBatches.set(batch, pending)
        if (pending.length >= total) {
          orderedBatches.delete(batch)
          for (const [index, entry] of pending.toReversed().entries()) {
            record({
              method: 'tools/call/reply',
              tool: 'owner',
              batch,
              request_id: typeof entry.args?.request_id === 'string' ? entry.args.request_id : null,
              completion_index: index,
            })
            send({ id: entry.id, result: entry.result })
          }
        }
        return
      }
      reply(ownerResult(key, owner, args))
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
