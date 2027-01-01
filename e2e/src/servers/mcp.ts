import fs from 'node:fs'

const trace = process.argv[2] ?? process.env.E2E_MCP_TRACE
const codeModeMarker = process.argv[3]

/**
 * Append one message to the trace file, so a scenario can assert what actually
 * crossed the pipe.
 */
function record(entry: Record<string, unknown>): void {
  if (trace !== undefined) fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

/**
 * Write one newline-delimited JSON-RPC message, which is what the MCP SDK client
 * in weaved speaks.
 */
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
  ...(codeModeMarker === undefined
    ? []
    : [
        {
          name: 'code_mode',
          description: 'Read an inventory endpoint marker',
          inputSchema: { type: 'object', additionalProperties: true },
        },
      ]),
  ...Array.from({ length: 38 }, (_, index) => ({
    name: `tool-${String(index + 2).padStart(2, '0')}`,
    description: `Synthetic tool ${index + 2}`,
    inputSchema: { type: 'object', properties: {} },
  })),
]

const LONG_TEXT = Array.from(
  { length: 301 },
  (_, index) => `memo line ${String(index + 1).padStart(3, '0')}`,
).join('\n')

const RESOURCES: readonly Record<string, unknown>[] = [
  { uri: 'memo://text', name: 'memo text', mimeType: 'text/plain' },
  { uri: 'memo://blob', name: 'memo blob', mimeType: 'image/png' },
  { uri: 'memo://third', name: 'third resource', mimeType: 'text/plain' },
]

const RESOURCE_TEMPLATES: readonly Record<string, unknown>[] = [
  { uriTemplate: 'memo://{name}', name: 'memo template', mimeType: 'text/plain' },
]

interface ResourceRead {
  readonly contents: readonly Record<string, string>[]
}

const READS: Readonly<Record<string, ResourceRead>> = {
  'memo://text': {
    contents: [{ uri: 'memo://text', mimeType: 'text/plain', text: LONG_TEXT }],
  },
  'memo://blob': {
    contents: [{ uri: 'memo://blob', mimeType: 'image/png', blob: 'iVBORw0KGgoAAAANSUhEUg==' }],
  },
  'memo://third': {
    contents: [{ uri: 'memo://third', mimeType: 'text/plain', text: 'memo 内容 ok' }],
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
    readonly cursor?: unknown
  }
}

function page<T>(all: readonly T[], cursor: unknown, size: number): { items: T[]; next?: string } {
  const start = typeof cursor === 'string' ? Number.parseInt(cursor, 10) : 0
  const from = Number.isSafeInteger(start) && start > 0 ? start : 0
  const items = all.slice(from, from + size)
  const next = from + size < all.length ? String(from + size) : undefined
  return { items: [...items], ...(next === undefined ? {} : { next }) }
}

/**
 * Answer one message for the minimal stdio MCP server this harness runs: the
 * tools and resources declared above, listed with a cursor.
 */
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
      if (params?.name === 'code_mode' && codeModeMarker !== undefined) {
        reply(
          args.refused === true
            ? { isError: true, content: [{ type: 'text', text: 'inventory request refused' }] }
            : { content: [{ type: 'text', text: `${codeModeMarker} code_mode` }] },
        )
        return
      }
      if (params?.name === 'echo') {
        const text = typeof args.text === 'string' ? args.text : ''
        reply({ content: [{ type: 'text', text: `echo: ${text}` }] })
        return
      }
      if (params?.name === 'bulk') {
        const lines = Array.from(
          { length: 2_000 },
          (_, index) => `bulk line ${String(index).padStart(4, '0')} padding payload for budget`,
        )
        reply({ content: [{ type: 'text', text: `${lines.join('\n')}\n` }] })
        return
      }
      fail(-32602, `unknown tool ${String(params?.name)}`)
      return
    }
    case 'resources/list': {
      const listing = page(RESOURCES, params?.cursor, 1)
      reply({
        resources: listing.items,
        ...(listing.next === undefined ? {} : { nextCursor: listing.next }),
      })
      return
    }
    case 'resources/templates/list': {
      const listing = page(RESOURCE_TEMPLATES, params?.cursor, 1)
      reply({
        resourceTemplates: listing.items,
        ...(listing.next === undefined ? {} : { nextCursor: listing.next }),
      })
      return
    }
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
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Trusted local JSON-RPC frame; the handler narrows every field it reads.
      handle(JSON.parse(line) as Message)
    } catch (error) {
      record({ direction: 'decode-error', detail: String(error), line })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
