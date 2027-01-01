import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

export type Transport = 'json' | 'stream' | 'legacy'

const versions = { json: '2026-07-28', stream: '2025-11-25', legacy: '2024-11-05' }
const capabilities = { tools: {}, resources: {} }
const eventHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }

/** Tool names whose spelling must survive the whole MCP route unchanged. */
const dynamicTools = ['a-b', 'a_b', 'foo.bar', '1st', '工具', 'shell'] as const

interface Rpc {
  id?: string | number
  method: string
  params?: {
    name?: string
    arguments?: Record<string, unknown>
    cursor?: string
    uri?: string
    requestId?: string | number
    _meta?: Record<string, unknown>
    [name: string]: unknown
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
  /** Exact upstream tool arguments as received, for parameter-fidelity checks. */
  arguments?: unknown
  hasArguments?: boolean
}

export interface TraceEvent {
  readonly at: number
  readonly event: 'request' | 'reply' | 'abort'
  readonly tool?: string
  readonly id?: number | string
  readonly method?: string
  readonly arguments?: unknown
  readonly gate?: string
}

/** Independent wire peer. Only verdicts, never request headers, URLs or credentials, leave it. */
export async function endpoint(
  log: string,
  marker: string,
  transport: Transport,
  onEcho?: () => void | Promise<void>,
  inspectInputSchema?: Record<string, unknown>,
): Promise<Endpoint> {
  const version = versions[transport]
  const modern = transport === 'json'
  const legacy = transport === 'legacy'
  const secret = randomUUID()
  const variable = `NET_${marker.toUpperCase()}`
  const serverInfo = { name: marker, version: '1.0' }
  const receipts: Receipt[] = []
  const trace: TraceEvent[] = []
  const traceFile = path.join(
    path.dirname(log),
    `${path.basename(log).replace(/\.ndjson$/u, '')}.trace.ndjson`,
  )
  type TraceWaiter = {
    readonly predicate: (event: TraceEvent) => boolean
    readonly resolve: (event: TraceEvent) => void
  }
  const traceWaiters = new Set<TraceWaiter>()
  const recordTrace = (event: Omit<TraceEvent, 'at'>) => {
    const row: TraceEvent = { at: performance.now(), ...event }
    trace.push(row)
    fs.appendFileSync(traceFile, `${JSON.stringify({ marker, version, ...row })}\n`)
    for (const waiter of traceWaiters) {
      if (!waiter.predicate(row)) continue
      traceWaiters.delete(waiter)
      waiter.resolve(row)
    }
    return row
  }
  const record = (row: Receipt) => {
    receipts.push(row)
    fs.appendFileSync(log, `${JSON.stringify({ marker, version, ...row })}\n`)
  }
  const waiters = new Map<string, (() => void)[]>()
  function releaseGate(gate?: string): number {
    const names = gate === undefined || gate === '*' ? [...waiters.keys()] : [gate]
    let released = 0
    for (const name of names) {
      const list = waiters.get(name) ?? []
      waiters.delete(name)
      for (const wake of list) {
        released += 1
        wake()
      }
    }
    return released
  }
  function gateWait(gate: string, onAbort: (wake: () => void) => void): Promise<boolean> {
    const deferred = Promise.withResolvers<boolean>()
    let settled = false
    const finish = (released: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const list = waiters.get(gate) ?? []
      const at = list.indexOf(wake)
      if (at >= 0) list.splice(at, 1)
      if (list.length === 0) waiters.delete(gate)
      deferred.resolve(released)
    }
    const wake = () => finish(true)
    const list = waiters.get(gate) ?? []
    list.push(wake)
    waiters.set(gate, list)
    onAbort(() => finish(false))
    // Bound a forgotten release so a mistake fails the case instead of hanging dsh.
    const timer = setTimeout(() => finish(false), 25_000)
    return deferred.promise
  }
  const sessions = new Set<string>()
  const streams = new Map<string, http.ServerResponse>()
  const tools = [
    'echo',
    'bulk',
    'stall',
    'drop',
    'refuse',
    'reject',
    'inspect',
    'bulk_error',
    'gated',
    ...dynamicTools,
  ].map((name) => ({
    name,
    description: `${marker} ${name}`,
    inputSchema:
      name === 'inspect' && inspectInputSchema !== undefined
        ? inspectInputSchema
        : name === 'echo' || dynamicTools.some((dynamic) => dynamic === name)
          ? { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
          : name === 'gated'
            ? {
                type: 'object',
                properties: { gate: { type: 'string' }, text: { type: 'string' } },
                additionalProperties: true,
              }
            : { type: 'object', properties: {} },
  }))

  function answer(rpc: Rpc) {
    const { method, params, id } = rpc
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
        const name = params?.name
        if (name === 'refuse') {
          return reply({ isError: true, content: [{ type: 'text', text: 'user input rejected' }] })
        }
        if (name === 'reject') {
          return { ...base, error: { code: -32602, message: 'Bad arguments' } }
        }
        let text: string
        if (name === 'bulk') {
          text = `${marker} first\n${'bounded output payload\n'.repeat(3500)}${marker} last`
        } else if (name === 'bulk_error') {
          return reply({
            isError: true,
            content: [
              {
                type: 'text',
                text: `${marker} error-first\n${'bounded error payload\n'.repeat(3500)}${marker} error-last`,
              },
            ],
          })
        } else if (name === 'inspect') {
          text = JSON.stringify({
            marker,
            tool: name,
            arguments: params?.arguments ?? null,
          })
        } else if (name !== undefined && dynamicTools.some((dynamic) => dynamic === name)) {
          const args = params?.arguments ?? {}
          const value = typeof args['text'] === 'string' ? args['text'] : JSON.stringify(args)
          text = `${marker} ${name}: ${value}`
        } else if (name === 'gated') {
          const args = params?.arguments ?? {}
          const gate = typeof args['gate'] === 'string' ? args['gate'] : 'default'
          const value = typeof args['text'] === 'string' ? args['text'] : ''
          text = `${marker} gate:${gate}:${value}`
        } else {
          text = `${marker} echo: ${typeof params?.arguments?.text === 'string' ? params.arguments.text : ''}`
        }
        return reply({ content: [{ type: 'text', text }] })
      }
    }
    return { ...base, error: { code: -32601, message: 'Unknown method' } }
  }

  const writeReply = (
    rpc: Rpc,
    res: http.ServerResponse,
    stream: http.ServerResponse | undefined,
    tool: string | undefined,
    gate: string | undefined,
  ) => {
    const { id, method } = rpc
    const json = JSON.stringify(answer(rpc))
    const traced =
      tool !== undefined ||
      method === 'tools/call' ||
      method === 'server/discover' ||
      method === 'initialize'
    const report = (event: 'reply' | 'abort') => {
      if (!traced) return
      recordTrace({
        event,
        method,
        id,
        ...(tool === undefined ? {} : { tool }),
        ...(gate === undefined ? {} : { gate }),
      })
    }
    // The trace means the peer actually delivered the framed response. A close
    // before that is an abort, never a reply.
    const traceOnCompletion = (
      target: http.ServerResponse,
      complete: () => boolean,
      start: (done: (error?: Error | null) => void) => void,
    ) => {
      let settled = false
      const settle = (ok: boolean) => {
        if (settled) return
        settled = true
        target.off('close', onClose)
        target.off('error', onError)
        report(ok ? 'reply' : 'abort')
      }
      const onClose = () => {
        if (!complete()) settle(false)
      }
      const onError = () => settle(false)
      target.once('close', onClose)
      target.once('error', onError)
      start((error) => {
        if (error || target.destroyed || !complete()) settle(false)
        else settle(true)
      })
    }
    if (stream) {
      res.writeHead(202).end()
      if (stream.destroyed || stream.writableEnded) {
        report('abort')
        return
      }
      traceOnCompletion(
        stream,
        () => !stream.destroyed && !stream.writableEnded,
        (done) => {
          stream.write(`event: message\ndata: ${json}\n\n`, done)
        },
      )
    } else if (modern || method === 'server/discover') {
      res.writeHead(200, { 'content-type': 'application/json' })
      traceOnCompletion(
        res,
        () => res.writableFinished,
        (done) => {
          res.end(json, done)
        },
      )
    } else {
      if (method === 'initialize') {
        const key = randomUUID()
        sessions.add(key)
        res.setHeader('Mcp-Session-Id', key)
      }
      res.writeHead(200, eventHeaders)
      res.write(': heartbeat\r\n\r\nevent: message\r\nda')
      traceOnCompletion(
        res,
        () => res.writableFinished,
        (done) => {
          setImmediate(() => res.end(`ta: ${json}\r\n\r\n`, done))
        },
      )
    }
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
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Loopback fixture clients send the JSON-RPC body; the endpoint reads optional fields defensively.
    const rpc = JSON.parse(body) as Rpc
    const { id, method, params } = rpc
    const probe = method === 'server/discover'
    const initialize = method === 'initialize'
    const meta = params?.['_meta']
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
    const isCall = method === 'tools/call'
    record({
      verb,
      auth,
      valid,
      method,
      id: id ?? params?.requestId,
      tool,
      page: params?.cursor === 'second',
      ...(isCall
        ? {
            arguments: params?.arguments,
            hasArguments: Object.hasOwn(params ?? {}, 'arguments'),
          }
        : {}),
    })
    if (isCall || probe || initialize || id === undefined) {
      recordTrace({
        event: 'request',
        method,
        id: id ?? params?.requestId,
        ...(tool === undefined ? {} : { tool }),
        ...(isCall ? { arguments: params?.arguments } : {}),
      })
    }
    if (!valid) {
      res.writeHead(400).end('Wrong protocol, session or endpoint')
      return
    }
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    if (tool === 'echo') await onEcho?.()
    if (tool === 'stall') {
      res.on('close', () => {
        record({ verb, auth, valid, event: 'aborted', id })
        recordTrace({ event: 'abort', tool, id })
      })
      return
    }
    if (tool === 'drop') {
      res.destroy()
      return
    }
    if (tool === 'gated') {
      const args = params?.arguments ?? {}
      const gate = typeof args['gate'] === 'string' ? args['gate'] : 'default'
      let closed = false
      res.once('close', () => {
        closed = true
      })
      const released = await gateWait(gate, (wake) => res.once('close', wake))
      if (!released || closed) {
        record({ verb, auth, valid, tool, id, event: 'aborted' })
        recordTrace({ event: 'abort', tool, id, gate })
        return
      }
      writeReply(rpc, res, stream, tool, gate)
      return
    }
    writeReply(rpc, res, stream, tool, undefined)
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
    trace,
    secret,
    variable,
    transport,
    config: {
      type: legacy ? 'sse' : 'http',
      url: `http://127.0.0.1:${addr.port}/${legacy ? 'sse' : 'mcp'}`,
      headers: { Authorization: `Bearer \${${variable}}` },
    },
    release(gate?: string) {
      return releaseGate(gate)
    },
    waitFor(predicate, label, timeoutMs = 20_000) {
      const existing = trace.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      const deferred = Promise.withResolvers<TraceEvent>()
      const waiter: TraceWaiter = { predicate, resolve: deferred.resolve }
      traceWaiters.add(waiter)
      const timer = setTimeout(() => {
        traceWaiters.delete(waiter)
        deferred.reject(new Error(`${marker}: timed out waiting for ${label}`))
      }, timeoutMs)
      void deferred.promise.finally(() => clearTimeout(timer)).catch(() => {})
      return deferred.promise
    },
    close() {
      releaseGate('*')
      server.close()
      server.closeAllConnections()
    },
  }
}

export interface Endpoint {
  marker: string
  receipts: readonly Receipt[]
  readonly trace: readonly TraceEvent[]
  secret: string
  variable: string
  transport: Transport
  config: { type: 'sse' | 'http'; url: string; headers: { Authorization: string } }
  /** Wake every gated tool waiting for `gate`, or all of them when omitted. */
  release(gate?: string): number
  /** Resolve on the first current-or-future trace event matching the predicate. */
  waitFor(
    predicate: (event: TraceEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<TraceEvent>
  close(): void
}
