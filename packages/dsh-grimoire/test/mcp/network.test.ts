import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'

import { endpoint } from '../../../../e2e/src/net/endpoint.js'

import type { RequestListener } from 'node:http'

const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- disconnect the client before closing its endpoint and removing receipts
    await close()
  }
})

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  cleanup.push(() => {
    server.close()
    server.closeAllConnections()
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('loopback listener unavailable')
  return `http://127.0.0.1:${address.port}`
}

describe('network MCP client', () => {
  it.each(['json', 'stream', 'legacy'] as const)(
    'negotiates and uses %s through a complete session',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'host-mcp-net-'))
      cleanup.push(() => rm(root, { recursive: true, force: true }))
      const peer = await endpoint(join(root, 'receipts'), 'local', kind)
      cleanup.push(() => peer.close())
      const runtime = await createHostMcpRuntime(
        { local: peer.config },
        {
          environment: { [peer.variable]: peer.secret },
          connectTimeoutMs: 1500,
        },
      )
      cleanup.push(() => runtime.close())
      expect(runtime.listServers()).toEqual([{ name: 'local', status: 'running' }])
      expect(await runtime.describeTool('local', 'echo')).toMatchObject({ name: 'echo' })
      expect(
        await runtime.callTool('local', 'echo', { text: 'ok' }, { timeout: 1000 }),
      ).toMatchObject({ content: [{ text: 'local echo: ok' }] })
      expect(await runtime.listResources('local')).toMatchObject({
        resources: [{ uri: 'memo://one' }, { uri: 'memo://two' }],
      })
      const resourceText: unknown = expect.stringContaining('local resource')
      expect(await runtime.readResource('local', 'memo://two')).toMatchObject({
        contents: [{ text: resourceText }],
      })
      expect(await runtime.reload('local', { timeout: 1500 })).toMatchObject([
        { action: 'restarted', status: 'running' },
      ])
      expect(await runtime.listTools('local')).toContainEqual(
        expect.objectContaining({ name: 'echo' }),
      )
      expect(peer.receipts.every(({ valid, auth }) => valid && auth)).toBe(true)
      if (kind === 'json') {
        await expect(
          runtime.callTool('local', 'stall', {}, { timeout: 100 }),
        ).rejects.toMatchObject({ code: 'timeout' })
        await expect(
          runtime.callTool('local', 'drop', {}, { timeout: 1000 }),
        ).rejects.toMatchObject({ code: 'mcp_unavailable' })
        expect(peer.receipts.filter(({ tool }) => tool === 'drop')).toHaveLength(1)
      }
    },
  )

  it('bounds the initial SSE endpoint wait independently of an HTTP authentication failure', async () => {
    const secret = randomUUID()
    let authRequests = 0
    const url = await listen((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': waiting\n\n')
      } else {
        authRequests++
        res.writeHead(401).end(req.headers.authorization)
      }
    })
    const runtime = await createHostMcpRuntime(
      {
        auth: { type: 'http', url, headers: { Authorization: 'Bearer ${TOKEN}' } },
        hung: { type: 'sse', url },
      },
      { environment: { TOKEN: secret }, connectTimeoutMs: 300 },
    )
    cleanup.push(() => runtime.close())
    const statuses = runtime.listServers()
    expect(statuses).toMatchObject([
      { name: 'auth', status: 'failed', error: { code: 'unauthorized', data: { status: 401 } } },
      { name: 'hung', status: 'failed', error: { code: 'timeout' } },
    ])
    expect(JSON.stringify(statuses).includes(secret)).toBe(false)
    expect(authRequests).toBe(1)
  })

  it('resolves credentials again only on reload, including after a missing variable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'host-mcp-rotate-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const peer = await endpoint(join(root, 'receipts'), 'rotation', 'stream')
    cleanup.push(() => peer.close())
    const environment: Record<string, string> = {}
    const runtime = await createHostMcpRuntime({}, { environment })
    cleanup.push(() => runtime.close())
    const mapping = { alpha: peer.config }
    runtime.observeConfig(mapping)
    expect(await runtime.reload('alpha', { timeout: 1500 })).toMatchObject([
      { status: 'failed', error: { data: { reason: 'mcp_env_missing' } } },
    ])
    expect(runtime.pendingConfig()).toEqual([])
    environment[peer.variable] = peer.secret
    expect(runtime.observeConfig(mapping)).toEqual([])
    expect(peer.receipts).toEqual([])
    expect(await runtime.reload('alpha', { timeout: 1500 })).toMatchObject([{ status: 'running' }])
    expect(await runtime.listTools('alpha')).toContainEqual(
      expect.objectContaining({ name: 'echo' }),
    )
    await runtime.close()
    expect(peer.receipts).toContainEqual(
      expect.objectContaining({ verb: 'DELETE', valid: true, auth: true }),
    )
  })

  it('does not forward credentials to redirects or a foreign legacy message endpoint', async () => {
    let hits = 0
    const other = await listen((_req, res) => {
      hits++
      res.writeHead(403).end()
    })
    const url = await listen((req, res) => {
      if (req.url === '/sse') {
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .write(`event: endpoint\ndata: ${other}/post\n\n`)
      } else {
        res.writeHead(307, { location: other }).end()
      }
    })
    const headers = { Authorization: 'Bearer ${TOKEN}' }
    const runtime = await createHostMcpRuntime(
      {
        http: { type: 'http', url, headers },
        sse: { type: 'sse', url: `${url}/sse`, headers },
        redirect: { type: 'sse', url, headers },
      },
      { environment: { TOKEN: randomUUID() }, connectTimeoutMs: 500 },
    )
    cleanup.push(() => runtime.close())
    expect(runtime.listServers().map(({ status }) => status)).toEqual([
      'failed',
      'failed',
      'failed',
    ])
    expect(hits).toBe(0)
  })
})
