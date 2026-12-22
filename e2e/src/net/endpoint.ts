import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'

export type Transport = 'json' | 'stream' | 'legacy'

const versions = { json: '2026-07-28', stream: '2025-11-25', legacy: '2024-11-05' }
const capabilities = { tools: {}, resources: {} }
const eventHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }

interface Rpc {
  id?: string | number
  method: string
  params?: {
    name?: string
    arguments?: { text?: string }
    cursor?: string
    uri?: string
    requestId?: string | number
    _meta?: Record<string, unknown>
  }
}

interface Receipt {
  verb: string
  method?: string
  tool?: string
  id?: number | string
  auth: boolean
  valid: boolean
  page?: boolean
  event?: string
}

/** Independent wire peer. Only verdicts, never request headers, URLs or credentials, leave it. */
export async function endpoint(
  log: string,
  marker: string,
  transport: Transport,
  onEcho?: () => void,
): Promise<Endpoint> {
  const version = versions[transport]
  const modern = transport === 'json'
  const legacy = transport === 'legacy'
  const secret = randomUUID()
  const variable = `NET_${marker.toUpperCase()}`
  const serverInfo = { name: marker, version: '1.0' }
  const receipts: Receipt[] = []
  const record = (row: Receipt) => {
    receipts.push(row)
    fs.appendFileSync(log, `${JSON.stringify({ marker, version, ...row })}\n`)
  }
  const sessions = new Set<string>()
  const streams = new Map<string, http.ServerResponse>()
  const tools = ['echo', 'bulk', 'stall', 'drop', 'refuse', 'reject'].map((name) => ({
    name,
    description: `${marker} ${name}`,
    inputSchema:
      name === 'echo'
        ? { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
        : { type: 'object', properties: {} },
  }))
  function answer({ method, params, id }: Rpc) {
    const base = { jsonrpc: '2.0', id }
    const reply = (result: object) => ({
      ...base,
      result: modern
        ? {
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
            ...(method === 'tools/call' ? {} : { ttlMs: 0, cacheScope: 'private' }),
            ...result,
          }
        : result,
    })
    switch (method) {
      case 'server/discover':
        if (modern) return reply({ supportedVersions: [version], capabilities })
        break
      case 'initialize':
        if (!modern) return reply({ protocolVersion: version, capabilities, serverInfo })
        break
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools })
      case 'resources/list':
        if (params?.cursor === 'second')
          return reply({ resources: [{ uri: 'memo://two', name: 'second' }] })
        return reply({ resources: [{ uri: 'memo://one', name: 'first' }], nextCursor: 'second' })
      case 'resources/templates/list':
        return reply({ resourceTemplates: [{ uriTemplate: 'memo://{name}', name: 'template' }] })
      case 'resources/read':
        if (params?.uri === 'memo://two')
          return reply({
            contents: [
              {
                uri: params.uri,
                mimeType: 'text/plain',
                text: `${marker} resource\nsecond line\nlast line`,
              },
            ],
          })
        break
      case 'tools/call': {
        if (params?.name === 'refuse') {
          return reply({ isError: true, content: [{ type: 'text', text: 'user input rejected' }] })
        }
        if (params?.name === 'reject') {
          return { ...base, error: { code: -32602, message: 'Bad arguments' } }
        }
        const text =
          params?.name === 'bulk'
            ? `${marker} first\n${'bounded output payload\n'.repeat(3500)}${marker} last`
            : `${marker} echo: ${params?.arguments?.text ?? ''}`
        return reply({ content: [{ type: 'text', text }] })
      }
    }
    return { ...base, error: { code: -32601, message: 'Unknown method' } }
  }

  const serve = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const verb = req.method ?? ''
    const auth = req.headers.authorization === `Bearer ${secret}`
    if (!auth) {
      record({ verb, auth, valid: false })
      res.writeHead(401).end('Unauthorized')
      return
    }
    if (legacy && verb === 'GET' && url.pathname === '/sse') {
      const key = randomUUID()
      streams.set(key, res)
      record({ verb, auth, valid: true, event: 'endpoint' })
      res.writeHead(200, eventHeaders)
      res.write(`event: endpoint\ndata: /messages?session=${key}\n\n`)
      res.on('close', () => {
        streams.delete(key)
        record({ verb, auth, valid: true, event: 'closed' })
      })
      return
    }
    const stream = streams.get(url.searchParams.get('session') ?? '')
    const sid = req.headers['mcp-session-id']
    const active = typeof sid === 'string' && sessions.has(sid)
    if (verb !== 'POST') {
      const valid = transport === 'stream' && active && url.pathname === '/mcp'
      record({ verb, auth, valid })
      if (valid && verb === 'DELETE') {
        sessions.delete(sid)
        res.writeHead(204).end()
      } else res.writeHead(405).end()
      return
    }
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += String(chunk)
    const rpc = JSON.parse(body) as Rpc
    const { id, method, params } = rpc
    const probe = method === 'server/discover'
    const initialize = method === 'initialize'
    const meta = params?._meta
    const protocol = req.headers['mcp-protocol-version']
    const valid = legacy
      ? url.pathname === '/messages' && stream !== undefined
      : url.pathname === '/mcp' &&
        (modern
          ? !initialize &&
            sid === undefined &&
            protocol === version &&
            req.headers['mcp-method'] === method &&
            meta?.['io.modelcontextprotocol/protocolVersion'] === version &&
            typeof meta['io.modelcontextprotocol/clientInfo'] === 'object' &&
            typeof meta['io.modelcontextprotocol/clientCapabilities'] === 'object'
          : probe || initialize
            ? sid === undefined
            : active && protocol === version)
    const tool = method === 'tools/call' ? params?.name : undefined
    record({
      verb,
      auth,
      valid,
      method,
      id: id ?? params?.requestId,
      tool,
      page: params?.cursor === 'second',
    })
    if (!valid) {
      res.writeHead(400).end('Wrong protocol, session or endpoint')
      return
    }
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    if (tool === 'echo') onEcho?.()
    if (tool === 'stall') {
      res.on('close', () => record({ verb, auth, valid, event: 'aborted', id }))
      return
    }
    if (tool === 'drop') {
      res.destroy()
      return
    }
    const json = JSON.stringify(answer(rpc))
    if (stream) {
      res.writeHead(202).end()
      stream.write(`event: message\ndata: ${json}\n\n`)
    } else if (modern || probe) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(json)
    } else {
      if (initialize) {
        const key = randomUUID()
        sessions.add(key)
        res.setHeader('Mcp-Session-Id', key)
      }
      res.writeHead(200, eventHeaders)
      res.write(': heartbeat\r\n\r\nevent: message\r\nda')
      setImmediate(() => res.end(`ta: ${json}\r\n\r\n`))
    }
  }
  const server = http.createServer((req, res) => {
    void serve(req, res).catch(() => {
      record({ verb: 'malformed', auth: false, valid: false })
      res.destroy()
    })
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  return {
    marker,
    receipts,
    secret,
    variable,
    transport,
    config: {
      type: legacy ? 'sse' : 'http',
      url: `http://127.0.0.1:${addr.port}/${legacy ? 'sse' : 'mcp'}`,
      headers: { Authorization: `Bearer \${${variable}}` },
    },
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

export interface Endpoint {
  marker: string
  receipts: readonly Receipt[]
  secret: string
  variable: string
  transport: Transport
  config: { type: 'sse' | 'http'; url: string; headers: { Authorization: string } }
  close(): void
}
