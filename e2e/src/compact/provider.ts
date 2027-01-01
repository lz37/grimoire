import fs from 'node:fs'
import http from 'node:http'

import { object } from '../harness/arguments.ts'

import {
  completionEvents,
  failedEvents,
  itemsOfType,
  itemText,
  responseObject,
  sseFrame,
  usage as defaultUsage,
} from './protocol.ts'

import type { IncomingMessage, Server, ServerResponse } from 'node:http'

import type { JsonRecord, ResponseItem, SseEvent, Usage } from './protocol.ts'

export type Endpoint = 'responses' | 'compact' | 'codex'

export interface CapturedRequest {
  readonly seq: number
  readonly endpoint: Endpoint
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly rawBody: string
  readonly body: JsonRecord
}

export type Reply =
  | {
      readonly kind: 'items'
      readonly items: readonly ResponseItem[]
      readonly responseId?: string
      readonly model?: string
      readonly doneMarker?: boolean
      readonly status?: 'completed' | 'incomplete'
      readonly incomplete?: JsonRecord
      readonly itemEvents?: 'both' | 'added-only' | 'done-only'
      readonly terminalEvent?: 'response.completed' | 'response.done'
      readonly usage?: Usage
    }
  | {
      readonly kind: 'window'
      readonly output: readonly ResponseItem[]
      readonly responseId?: string
      readonly usage?: Usage
    }
  | { readonly kind: 'events'; readonly events: readonly SseEvent[]; readonly doneMarker?: boolean }
  | { readonly kind: 'json'; readonly body: JsonRecord; readonly status?: number }
  | { readonly kind: 'error'; readonly status: number; readonly body: JsonRecord }
  | {
      readonly kind: 'failed'
      readonly responseId?: string
      readonly model?: string
      readonly code?: string
      readonly message?: string
    }
  | { readonly kind: 'abort'; readonly events?: readonly SseEvent[] }
  | {
      readonly kind: 'hang'
      readonly events?: readonly SseEvent[]
      readonly release?: Promise<void>
    }

export type ProviderHandler = (
  request: CapturedRequest,
  requests: readonly CapturedRequest[],
) => Reply | Promise<Reply>

export interface CodexAuthOptions {
  readonly enforceAuth?: boolean
  readonly token?: string
  readonly accountId?: string
  /** Multiple accepted synthetic identities, for account-change scenarios. */
  readonly accounts?: readonly { readonly token: string; readonly accountId: string }[]
}

export interface ProviderOptions {
  /** Scripted responder; omission answers every request with a simple echo. */
  readonly handler?: ProviderHandler
  readonly model?: string
  readonly host?: string
  readonly doneMarker?: boolean
  readonly codex?: CodexAuthOptions
  /** Append each request (redacted headers, synthetic bodies only) as NDJSON. */
  readonly logPath?: string
}

export interface ResponsesProvider {
  readonly origin: string
  readonly baseURL: string
  readonly port: number
  readonly model: string
  readonly requests: readonly CapturedRequest[]
  waitForRequest(
    predicate: (request: CapturedRequest) => boolean,
    options?: { readonly timeoutMs?: number; readonly after?: number },
  ): Promise<CapturedRequest>
  waitForRequests(count: number, options?: { readonly timeoutMs?: number }): Promise<void>
  requestsOf(endpoint: Endpoint | 'all'): CapturedRequest[]
  close(): Promise<void>
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

function endpointOf(pathname: string): Endpoint | undefined {
  if (pathname === '/v1/responses/compact' || pathname === '/responses/compact') return 'compact'
  if (
    pathname === '/v1/codex/responses' ||
    pathname === '/codex/responses' ||
    pathname === '/backend-api/codex/responses'
  )
    return 'codex'
  if (pathname === '/v1/responses' || pathname === '/responses') return 'responses'
  return undefined
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function writeSse(res: ServerResponse, events: readonly SseEvent[]): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  for (const event of events) res.write(sseFrame(event.event, event.data))
}

interface SseReply {
  readonly events: readonly SseEvent[]
  readonly doneMarker?: boolean
}

function sseReply(reply: Reply, request: CapturedRequest, model: string): SseReply {
  const responseId =
    reply.kind === 'items' || reply.kind === 'failed' || reply.kind === 'window'
      ? (reply.responseId ?? `resp_${String(request.seq)}`)
      : `resp_${String(request.seq)}`
  const replyModel =
    reply.kind === 'items' || reply.kind === 'failed' ? (reply.model ?? model) : model

  if (reply.kind === 'failed') {
    return {
      events: failedEvents({
        responseId,
        model: replyModel,
        ...(reply.code === undefined ? {} : { code: reply.code }),
        ...(reply.message === undefined ? {} : { message: reply.message }),
      }),
    }
  }
  if (reply.kind === 'items') {
    return {
      events: completionEvents({
        responseId,
        model: replyModel,
        output: reply.items,
        ...(reply.status === undefined ? {} : { status: reply.status }),
        ...(reply.incomplete === undefined ? {} : { incomplete: reply.incomplete }),
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
        ...(reply.itemEvents === undefined ? {} : { itemEvents: reply.itemEvents }),
        ...(reply.terminalEvent === undefined ? {} : { terminalEvent: reply.terminalEvent }),
      }),
      ...(reply.doneMarker === undefined ? {} : { doneMarker: reply.doneMarker }),
    }
  }
  if (reply.kind === 'window') {
    return {
      events: completionEvents({
        responseId,
        model,
        output: reply.output,
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      }),
    }
  }
  if (reply.kind === 'events') {
    return {
      events: reply.events,
      ...(reply.doneMarker === undefined ? {} : { doneMarker: reply.doneMarker }),
    }
  }
  return { events: [] }
}

/** Append SSE events to a raw NDJSON log when requested by the scenario. */
function logRequest(logPath: string | undefined, request: CapturedRequest): void {
  if (logPath === undefined) return
  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [
      name,
      /authorization|cookie|token|key/iu.test(name) ? '<redacted>' : value,
    ]),
  )
  fs.appendFileSync(logPath, `${JSON.stringify({ ...request, headers })}\n`, { mode: 0o600 })
}

export async function startResponsesProvider(
  options: ProviderOptions = {},
): Promise<ResponsesProvider> {
  const model = options.model ?? 'fixture-model'
  const requests: CapturedRequest[] = []
  const waiters: {
    readonly predicate: (request: CapturedRequest) => boolean
    readonly resolve: (request: CapturedRequest) => void
    readonly reject: (error: Error) => void
    readonly timer: NodeJS.Timeout
  }[] = []
  const openResponses = new Set<ServerResponse>()
  const server: Server = http.createServer((req, res) => {
    void handle(req, res)
  })

  const notify = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]
      if (waiter === undefined) continue
      const found = requests.find((request) => waiter.predicate(request))
      if (found === undefined) continue
      clearTimeout(waiter.timer)
      waiters.splice(index, 1)
      waiter.resolve(found)
    }
  }

  const handler = options.handler ?? defaultHandler(model)
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const endpoint = endpointOf(url.pathname)
      if (req.method !== 'POST' || endpoint === undefined) {
        sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
        return
      }
      const rawBody = await readBody(req)
      let body: JsonRecord = {}
      try {
        const parsed: unknown = rawBody.length === 0 ? {} : JSON.parse(rawBody)
        if (object(parsed)) body = parsed
      } catch {
        sendJson(res, 400, {
          error: { message: 'invalid json body', type: 'invalid_request_error' },
        })
        return
      }
      const request: CapturedRequest = {
        seq: requests.length,
        endpoint,
        method: req.method,
        path: url.pathname,
        headers: req.headers,
        rawBody,
        body,
      }
      requests.push(request)
      logRequest(options.logPath, request)
      notify()

      if (endpoint === 'codex' && options.codex?.enforceAuth === true) {
        const auth = headerValue(req.headers, 'authorization')
        const account = headerValue(req.headers, 'chatgpt-account-id')
        const accepted =
          options.codex.accounts !== undefined
            ? options.codex.accounts.some(
                (entry) => auth === `Bearer ${entry.token}` && account === entry.accountId,
              )
            : auth === `Bearer ${options.codex.token ?? 'synthetic-codex-token'}` &&
              (options.codex.accountId === undefined || account === options.codex.accountId)
        if (!accepted) {
          const knownAccount =
            options.codex.accounts !== undefined
              ? options.codex.accounts.some((entry) => auth === `Bearer ${entry.token}`)
              : auth === `Bearer ${options.codex.token ?? 'synthetic-codex-token'}`
          sendJson(res, knownAccount ? 403 : 401, {
            error: {
              message: knownAccount
                ? 'synthetic codex account mismatch'
                : 'synthetic codex authorization rejected',
              type: 'invalid_request_error',
              code: knownAccount ? 'invalid_account' : 'invalid_api_key',
            },
          })
          return
        }
      }

      const reply = await handler(request, requests.slice())
      if (reply.kind === 'error') {
        sendJson(res, reply.status, reply.body)
        return
      }
      if (reply.kind === 'json') {
        sendJson(res, reply.status ?? 200, reply.body)
        return
      }
      if (endpoint === 'compact') {
        if (reply.kind === 'items' || reply.kind === 'window') {
          const output = reply.kind === 'items' ? reply.items : reply.output
          sendJson(res, 200, {
            id: reply.responseId ?? `cmp_resp_${String(request.seq)}`,
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output,
            usage: reply.usage ?? defaultUsage(),
          })
          return
        }
        if (reply.kind === 'failed') {
          sendJson(res, 500, {
            error: {
              message: reply.message ?? 'synthetic compact failure',
              type: 'server_error',
              code: reply.code ?? 'server_error',
            },
          })
          return
        }
        sendJson(res, 400, {
          error: {
            message: 'unsupported reply for compact endpoint',
            type: 'invalid_request_error',
          },
        })
        return
      }

      if (body['stream'] === false && (reply.kind === 'items' || reply.kind === 'window')) {
        const output = reply.kind === 'items' ? reply.items : reply.output
        sendJson(
          res,
          reply.kind === 'items' && reply.status === 'incomplete' ? 200 : 200,
          responseObject({
            id: reply.responseId ?? `resp_${String(request.seq)}`,
            model: reply.kind === 'items' ? (reply.model ?? model) : model,
            status: reply.kind === 'items' ? (reply.status ?? 'completed') : 'completed',
            output,
            ...(reply.kind === 'items' && reply.status === 'incomplete'
              ? { incomplete: reply.incomplete ?? { reason: 'max_output_tokens' } }
              : {}),
            ...(reply.usage === undefined ? {} : { usage: reply.usage }),
          }),
        )
        return
      }

      if (reply.kind === 'failed') {
        const { events } = sseReply(reply, request, model)
        writeSse(res, events)
        res.end()
        return
      }
      if (reply.kind === 'abort') {
        writeSse(res, reply.events ?? [])
        if ((reply.events ?? []).length === 0) {
          res.destroy()
          return
        }
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) res.destroy()
        }, 15)
        timer.unref()
        res.once('close', () => clearTimeout(timer))
        return
      }
      if (reply.kind === 'hang') {
        writeSse(res, reply.events ?? [])
        openResponses.add(res)
        res.once('close', () => openResponses.delete(res))
        if (reply.release !== undefined) {
          void reply.release.then(() => {
            openResponses.delete(res)
            if (!res.destroyed && !res.writableEnded) res.end()
          })
        }
        return
      }
      const { events, doneMarker } = sseReply(reply, request, model)
      writeSse(res, events)
      if (doneMarker === true || (doneMarker === undefined && options.doneMarker === true)) {
        res.write('data: [DONE]\n\n')
      }
      res.end()
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: {
            message: error instanceof Error ? error.message : String(error),
            type: 'server_error',
          },
        })
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
  }

  await new Promise<void>((resolve) => {
    server.listen(0, options.host ?? '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('provider did not bind loopback')
  const port = address.port
  const origin = `http://127.0.0.1:${String(port)}`

  return {
    origin,
    baseURL: `${origin}/v1`,
    port,
    model,
    get requests() {
      return requests
    },
    waitForRequest(predicate, waitOptions = {}) {
      const after = waitOptions.after ?? 0
      const found = requests.slice(after).find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      const timeoutMs = waitOptions.timeoutMs ?? 20_000
      return new Promise<CapturedRequest>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index !== -1) waiters.splice(index, 1)
          reject(new Error(`timed out waiting for provider request after ${String(after)}`))
        }, timeoutMs)
        const waiter = {
          predicate: (request: CapturedRequest) => request.seq >= after && predicate(request),
          resolve,
          reject,
          timer,
        }
        waiters.push(waiter)
      })
    },
    waitForRequests(count, waitOptions = {}) {
      if (requests.length >= count) return Promise.resolve()
      const timeoutMs = waitOptions.timeoutMs ?? 20_000
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `timed out waiting for ${String(count)} provider requests; saw ${String(requests.length)}`,
            ),
          )
        }, timeoutMs)
        const check = () => {
          if (requests.length >= count) {
            clearTimeout(timer)
            resolve()
          } else {
            setTimeout(check, 10)
          }
        }
        setTimeout(check, 10)
      })
    },
    requestsOf(endpoint) {
      return requests.filter((request) => endpoint === 'all' || request.endpoint === endpoint)
    },
    async close() {
      for (const res of openResponses) {
        if (!res.destroyed) res.destroy()
      }
      openResponses.clear()
      for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer)
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

/** A minimal default responder: echoes the latest user message as assistant text. */
export function defaultHandler(model: string): ProviderHandler {
  return (request) => {
    if (request.endpoint === 'compact') {
      return {
        kind: 'window',
        output: [
          {
            id: `cmp_${String(request.seq)}`,
            type: 'compaction',
            encrypted_content: `gAAAAAB-default-${String(request.seq)}`,
          },
        ],
      }
    }
    const messages = itemsOfType(request.body, 'message')
    const lastUser = [...messages].reverse().find((item) => item.role === 'user')
    const text = lastUser === undefined ? 'empty' : itemText(lastUser)
    return {
      kind: 'items',
      responseId: `resp_${String(request.seq)}`,
      model,
      items: [
        {
          id: `msg_${String(request.seq)}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: `echo:${text}`, annotations: [] }],
        },
      ],
    }
  }
}

// ---------------------------------------------------------------------------
// Simulated forwarding proxy / stripping gateway
// ---------------------------------------------------------------------------

export interface StrippingProxyOptions {
  /** Upstream provider origin, e.g. `http://127.0.0.1:1234`. */
  readonly upstreamOrigin: string
  /** Top-level request body fields dropped before forwarding. */
  readonly stripRequestFields?: readonly string[]
  /** Remove every `compaction` entry from `context_management`. */
  readonly stripContextManagement?: boolean
  /** Remove request `input` items of these types (e.g. `configuration_update`). */
  readonly stripInputItemTypes?: readonly string[]
  /** Reject the compact endpoint with this HTTP status. */
  readonly rejectCompactStatus?: number
  /** Reject `/responses` requests that carry these fields (simulating a gateway refusal). */
  readonly rejectFields?: readonly string[]
  readonly rejectStatus?: number
  /** Remove response output items of these types from stream events and terminal output. */
  readonly stripResponseItemTypes?: readonly string[]
  /** Remove SSE events with these event names. */
  readonly stripSseEventTypes?: readonly string[]
}

export interface ProxyExchange {
  readonly seq: number
  readonly endpoint: Endpoint | undefined
  readonly method: string
  readonly path: string
  readonly clientBody: JsonRecord
  readonly forwardedBody: JsonRecord
  readonly responseStatus: number
  readonly rejected?: string
}

export interface StrippingProxy {
  readonly origin: string
  readonly baseURL: string
  readonly port: number
  readonly exchanges: readonly ProxyExchange[]
  close(): Promise<void>
}

function endpointFromPath(pathname: string): Endpoint | undefined {
  return endpointOf(pathname)
}

function cloneBody(value: JsonRecord): JsonRecord {
  return JSON.parse(JSON.stringify(value)) as JsonRecord
}

function filterSseText(text: string, options: StrippingProxyOptions): string {
  const types = new Set(options.stripResponseItemTypes ?? [])
  const eventNames = new Set(options.stripSseEventTypes ?? [])
  if (types.size === 0 && eventNames.size === 0) return text
  const blocks = text.split('\n\n')
  const kept: string[] = []
  for (const block of blocks) {
    if (block.trim().length === 0) continue
    const lines = block.split('\n')
    let eventName: string | undefined
    let data = ''
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) data += line.slice(5).trimStart()
    }
    if (eventName !== undefined && eventNames.has(eventName)) continue
    if (data === '[DONE]') {
      kept.push(block)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      kept.push(block)
      continue
    }
    if (!object(parsed)) {
      kept.push(block)
      continue
    }
    const type = typeof parsed['type'] === 'string' ? parsed['type'] : eventName
    if (type !== undefined && eventNames.has(type)) continue
    if (
      (type === 'response.output_item.added' || type === 'response.output_item.done') &&
      object(parsed['item']) &&
      types.has(String(parsed['item']['type']))
    ) {
      continue
    }
    if (
      (type === 'response.completed' || type === 'response.incomplete') &&
      object(parsed['response'])
    ) {
      const response = parsed['response']
      if (Array.isArray(response['output'])) {
        response['output'] = response['output'].filter(
          (item) => !(object(item) && types.has(String(item['type']))),
        )
      }
    }
    kept.push(
      `${eventName === undefined ? '' : `event: ${eventName}\n`}data: ${JSON.stringify(parsed)}`,
    )
  }
  return `${kept.join('\n\n')}\n\n`
}

function filterJsonBody(text: string, options: StrippingProxyOptions): string {
  const types = new Set(options.stripResponseItemTypes ?? [])
  if (types.size === 0) return text
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (!object(parsed) || !Array.isArray(parsed['output'])) return text
  parsed['output'] = parsed['output'].filter(
    (item) => !(object(item) && types.has(String(item['type']))),
  )
  return JSON.stringify(parsed)
}

export async function startStrippingProxy(options: StrippingProxyOptions): Promise<StrippingProxy> {
  const exchanges: ProxyExchange[] = []
  const upstream = new URL(options.upstreamOrigin)
  const server = http.createServer((req, res) => {
    void handle(req, res)
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const endpoint = endpointFromPath(url.pathname)
    const raw = await readBody(req)
    let clientBody: JsonRecord = {}
    try {
      const parsed: unknown = raw.length === 0 ? {} : JSON.parse(raw)
      if (object(parsed)) clientBody = parsed
    } catch {
      sendJson(res, 400, { error: { message: 'invalid json body', type: 'invalid_request_error' } })
      return
    }
    const forwarded = cloneBody(clientBody)
    if (endpoint === 'compact' && options.rejectCompactStatus !== undefined) {
      exchanges.push({
        seq: exchanges.length,
        endpoint,
        method: req.method ?? 'POST',
        path: url.pathname,
        clientBody,
        forwardedBody: forwarded,
        responseStatus: options.rejectCompactStatus,
        rejected: 'compact endpoint unsupported',
      })
      sendJson(res, options.rejectCompactStatus, {
        error: {
          message: 'synthetic gateway does not expose /responses/compact',
          type: 'invalid_request_error',
          code: 'endpoint_not_supported',
        },
      })
      return
    }
    for (const field of options.stripRequestFields ?? []) delete forwarded[field]
    if (options.stripContextManagement === true) {
      if (Array.isArray(forwarded['context_management'])) {
        forwarded['context_management'] = (forwarded['context_management'] as unknown[]).filter(
          (entry) => !(object(entry) && entry['type'] === 'compaction'),
        )
        if ((forwarded['context_management'] as unknown[]).length === 0)
          delete forwarded['context_management']
      }
      delete forwarded['compact_threshold']
    }
    if ((options.stripInputItemTypes ?? []).length > 0 && Array.isArray(forwarded['input'])) {
      const remove = new Set(options.stripInputItemTypes ?? [])
      forwarded['input'] = (forwarded['input'] as unknown[]).filter(
        (item) => !(object(item) && remove.has(String(item['type']))),
      )
    }
    if ((options.rejectFields ?? []).some((field) => field in forwarded)) {
      exchanges.push({
        seq: exchanges.length,
        endpoint,
        method: req.method ?? 'POST',
        path: url.pathname,
        clientBody,
        forwardedBody: forwarded,
        responseStatus: options.rejectStatus ?? 400,
        rejected: 'field refused',
      })
      sendJson(res, options.rejectStatus ?? 400, {
        error: {
          message: 'synthetic gateway rejected request field',
          type: 'invalid_request_error',
          code: 'unsupported_parameter',
        },
      })
      return
    }

    const forwardBody = JSON.stringify(forwarded)
    const headers: Record<string, string | string[]> = { ...req.headers } as Record<
      string,
      string | string[]
    >
    delete headers['content-length']
    delete headers['transfer-encoding']
    delete headers['host']
    headers['content-length'] = String(Buffer.byteLength(forwardBody))
    const upstreamReq = http.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        path: `${url.pathname}${url.search}`,
        method: req.method ?? 'POST',
        headers,
      },
      (upstreamRes) => {
        const chunks: Buffer[] = []
        upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk))
        upstreamRes.on('end', () => {
          const upstreamText = Buffer.concat(chunks).toString('utf8')
          const contentType = upstreamRes.headers['content-type']
          const contentTypeText = typeof contentType === 'string' ? contentType : ''
          const transform =
            (options.stripResponseItemTypes ?? []).length > 0 ||
            (options.stripSseEventTypes ?? []).length > 0
          const text = !transform
            ? upstreamText
            : contentTypeText.includes('text/event-stream')
              ? filterSseText(upstreamText, options)
              : filterJsonBody(upstreamText, options)
          exchanges.push({
            seq: exchanges.length,
            endpoint,
            method: req.method ?? 'POST',
            path: url.pathname,
            clientBody,
            forwardedBody: forwarded,
            responseStatus: upstreamRes.statusCode ?? 500,
          })
          const outHeaders = { ...upstreamRes.headers }
          delete outHeaders['transfer-encoding']
          delete outHeaders['content-length']
          outHeaders['content-length'] = String(Buffer.byteLength(text))
          res.writeHead(upstreamRes.statusCode ?? 500, outHeaders)
          res.end(text)
        })
      },
    )
    upstreamReq.on('error', (error) => {
      exchanges.push({
        seq: exchanges.length,
        endpoint,
        method: req.method ?? 'POST',
        path: url.pathname,
        clientBody,
        forwardedBody: forwarded,
        responseStatus: 502,
        rejected: error.message,
      })
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            message: `synthetic proxy upstream failure: ${error.message}`,
            type: 'server_error',
          },
        })
      }
    })
    upstreamReq.end(forwardBody)
  }

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('proxy did not bind loopback')
  const port = address.port
  const origin = `http://127.0.0.1:${String(port)}`
  return {
    origin,
    baseURL: `${origin}/v1`,
    port,
    get exchanges() {
      return exchanges
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
