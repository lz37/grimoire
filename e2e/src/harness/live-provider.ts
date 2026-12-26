import type { ServerResponse } from 'node:http'

export const LIVE_MEMORY_LIMIT = 3

export interface LiveModel {
  readonly endpoint: string
  readonly model: string
}

/** This acceptance probe never consumes a configured gateway or inherited key. */
export function localLiveModel(): LiveModel {
  const raw = process.env.E2E_MEMORY_LIVE_URL
  const model = process.env.E2E_MEMORY_LIVE_MODEL
  const url = raw === undefined ? null : URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/v1\/?$/u.test(url.pathname) ||
    !model ||
    !/^[a-z\d_./:-]{1,160}$/iu.test(model)
  ) {
    throw new Error(
      'Set E2E_MEMORY_LIVE_URL=http://127.0.0.1:<port>/v1 and E2E_MEMORY_LIVE_MODEL to an explicitly authorized local model.',
    )
  }
  return { endpoint: new URL('/v1/chat/completions', url).href, model }
}

export async function forwardLocal(
  route: LiveModel,
  body: Record<string, unknown>,
  response: ServerResponse,
): Promise<void> {
  const cancelled = new AbortController()
  response.once('close', () => cancelled.abort())
  try {
    const upstream = await fetch(route.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ ...body, model: route.model }),
      redirect: 'error',
      signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(45_000)]),
    })
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel()
      response.writeHead(502).end(`local model request failed (HTTP ${upstream.status})`)
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const reader = upstream.body.getReader()
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- Forward each SSE chunk before reading the next.
      const part = await reader.read()
      if (part.done) break
      response.write(part.value)
    }
    response.end()
  } catch {
    if (!response.headersSent) response.writeHead(502).end('local model transport failed')
    else response.destroy()
  }
}
