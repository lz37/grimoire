import { createServer } from 'node:http'

import type { ServerResponse } from 'node:http'

export type Request = { method: string; url: URL; body: unknown; authorization: string | undefined }
export type Handler = (request: Request, response: ServerResponse) => void

export const FEATURES = {
  observations: true,
  mcp: false,
  worker: true,
  bank_config_api: false,
  bank_llm_health: false,
  file_upload_api: false,
  document_export_api: false,
  document_import_api: false,
  knowledge_banks: false,
  audit_log: false,
  llm_trace: false,
  store_document_text: true,
}

/** The production SDK dispatches real HTTP to this private listener. */
export async function loopback(
  handle: Handler,
  version: (() => unknown) | null = () => '1.3.0',
  features: () => unknown = () => FEATURES,
) {
  const requests: Request[] = []
  const server = createServer((req, res) => {
    req.setEncoding('utf8')
    let data = ''
    req.on('data', (chunk: string) => {
      data += chunk
    })
    req.on('end', () => {
      if (req.url === undefined || req.method === undefined) {
        res.writeHead(400).end()
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const body: unknown = data === '' ? undefined : JSON.parse(data)
      const request = { url, method: req.method, body, authorization: req.headers.authorization }
      requests.push(request)
      if (url.pathname === '/version' && request.method === 'GET' && version !== null) {
        reply(res, { api_version: version(), features: features() })
      } else handle(request, res)
    })
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('fixture listener is unavailable')
  let closing: Promise<void> | undefined
  const close = () => {
    if (closing !== undefined) return closing
    const closed = Promise.withResolvers<void>()
    closing = closed.promise
    server.close(() => closed.resolve())
    server.closeAllConnections()
    return closing
  }
  return { url: `http://127.0.0.1:${address.port}`, requests, close }
}

export function reply(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

export function list(request: Request, response: ServerResponse, entries: unknown[]): void {
  const offset = Number(request.url.searchParams.get('offset'))
  const limit = Number(request.url.searchParams.get('limit'))
  reply(response, {
    items: entries.slice(offset, offset + limit),
    total: entries.length,
    offset,
    limit,
  })
}
