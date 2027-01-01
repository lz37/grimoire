import { ResourceTemplate } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'

import { ENDPOINT, factoryOf, linkedFactoryOf, linkServer } from './support.js'

import type { McpServer } from '@modelcontextprotocol/server'

import type { HostMcpRuntime, McpTool } from '#dsh-grimoire/mcp/runtime'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'

import type { TestServer } from './support.js'

/** One tool's JSON name, narrowed from the JSON object the runtime returns. */
function nameOf(tool: McpTool): string {
  if (tool !== null && typeof tool === 'object' && !Array.isArray(tool)) {
    const name = tool['name']
    if (typeof name === 'string') return name
  }
  throw new Error('a listed tool carries no name')
}

/** The text blocks of one call result, narrowed from its JSON. */
function textsOf(result: McpTool): readonly string[] {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('a call result is not an object')
  }
  const content = result['content']
  if (!Array.isArray(content)) throw new Error('a call result carries no content array')
  return content.flatMap((block) => {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return []
    const text = block['text']
    return typeof text === 'string' ? [text] : []
  })
}

/** Register one echo tool that reports the arguments it received. */
function registerEcho(server: McpServer): void {
  server.registerTool(
    'echo',
    { description: 'Echo the arguments', inputSchema: z.object({ message: z.string() }) },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(args) }],
    }),
  )
}

/** Release a runtime and its linked servers without masking a test failure. */
async function shutdown(runtime: HostMcpRuntime, servers: readonly TestServer[]): Promise<void> {
  await runtime.close().catch(() => undefined)
  await Promise.all(servers.map((server) => server.server.close().catch(() => undefined)))
}

/** A tool that never answers, so a timeout or a cancellation is observable. */
function registerHang(server: McpServer, started?: () => void): void {
  server.registerTool('hang', { description: 'Never answers' }, async () => {
    started?.()
    return Promise.withResolvers<never>().promise
  })
}

describe('createHostMcpRuntime', () => {
  it('observes without connecting and applies only the selected service version', async () => {
    const gate = Promise.withResolvers<void>()
    const connecting = Promise.withResolvers<void>()
    const linked = linkedFactoryOf(
      ['alpha', 'beta', 'gamma'].map((name) => ({ name, register: registerEcho })),
      {
        gate(name, attempt) {
          if (name !== 'alpha' || attempt !== 2) return undefined
          connecting.resolve()
          return gate.promise
        },
      },
    )
    const initial = { alpha: { ...ENDPOINT, headers: { A: '1', B: '2' } }, beta: ENDPOINT }
    const runtime = await createHostMcpRuntime(initial, { transport: linked.factory })
    try {
      expect(
        runtime.observeConfig({
          beta: ENDPOINT,
          alpha: { ...ENDPOINT, headers: { b: '2', a: '1' } },
        }),
      ).toEqual([])
      const update = { alpha: { ...ENDPOINT, url: 'https://example.test/new' }, gamma: ENDPOINT }
      const modified = { family: 'mcp', kind: 'modified', server: 'alpha' }
      const removed = { family: 'mcp', kind: 'removed', server: 'beta' }
      const added = { family: 'mcp', kind: 'added', server: 'gamma' }
      expect(runtime.observeConfig(update)).toEqual([modified, removed, added])
      expect(runtime.observeConfig(update)).toEqual([])
      expect(runtime.observeConfig(initial)).toEqual([])
      expect(runtime.pendingConfig()).toEqual([])
      runtime.observeConfig(update)
      await expect(runtime.listTools('gamma')).rejects.toMatchObject({ code: 'bad_frame' })
      expect(linked.started()).toEqual(['alpha', 'beta'])
      const reload = runtime.reload('alpha', { timeout: 2000 })
      await connecting.promise
      const newer = { ...update, alpha: { ...ENDPOINT, url: 'https://example.test/newer' } }
      expect(runtime.observeConfig(newer)).toEqual([modified])
      gate.resolve()
      await reload
      expect(runtime.pendingConfig()).toEqual([modified, removed, added])
      await runtime.reload('alpha', { timeout: 2000 })
      expect(runtime.pendingConfig()).toEqual([removed, added])
      await runtime.reload('gamma', { timeout: 2000 })
      expect((await runtime.listTools('gamma')).map(nameOf)).toEqual(['echo'])
      expect(linked.servers()[1].closes()).toBe(0)
      expect((await runtime.listTools('beta')).map(nameOf)).toEqual(['echo'])
      expect(await runtime.reload('beta', { timeout: 2000 })).toEqual([
        { server: 'beta', action: 'removed', status: 'closed' },
      ])
      expect(linked.servers()[1].closes()).toBe(1)
      expect(runtime.pendingConfig()).toEqual([])
      expect(runtime.listServers().map(({ name }) => name)).toEqual(['alpha', 'gamma'])
    } finally {
      gate.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('coalesces duplicate reloads and serializes a newer definition behind one in flight', async () => {
    const enteredA = Promise.withResolvers<void>()
    const gateA = Promise.withResolvers<void>()
    const enteredB = Promise.withResolvers<void>()
    const gateB = Promise.withResolvers<void>()
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }], {
      gate(_name, attempt) {
        if (attempt === 2) {
          enteredA.resolve()
          return gateA.promise
        }
        if (attempt === 3) {
          enteredB.resolve()
          return gateB.promise
        }
        return undefined
      },
    })
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport: linked.factory })
    try {
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/a' } })
      const reloadA = runtime.reload('alpha', { timeout: 5000 })
      await enteredA.promise
      const duplicateA = runtime.reload('alpha', { timeout: 5000 })
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/b' } })
      const reloadB = runtime.reload('alpha', { timeout: 5000 })
      // B is a different definition, so it waits behind A instead of joining it.
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      gateA.resolve()
      await enteredB.promise
      const restarted = [{ server: 'alpha', action: 'restarted', status: 'running' }]
      expect(await reloadA).toEqual(restarted)
      expect(await duplicateA).toEqual(restarted)
      expect(runtime.pendingConfig()).toEqual([
        { family: 'mcp', kind: 'modified', server: 'alpha' },
      ])
      expect(linked.started()).toEqual(['alpha', 'alpha', 'alpha'])
      gateB.resolve()
      expect(await reloadB).toEqual(restarted)
      expect(runtime.pendingConfig()).toEqual([])
    } finally {
      gateA.resolve()
      gateB.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('serializes a newer reload even after the older caller times out', async () => {
    const enteredA = Promise.withResolvers<void>()
    const gateA = Promise.withResolvers<void>()
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }], {
      gate(_name, attempt) {
        if (attempt !== 2) return undefined
        enteredA.resolve()
        return gateA.promise
      },
    })
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport: linked.factory })
    try {
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/a' } })
      const timedOut = runtime.reload('alpha', { timeout: 25 })
      await enteredA.promise
      await expect(timedOut).rejects.toMatchObject({
        code: 'timeout',
        data: { reason: 'mcp_reload_in_progress', server: 'alpha' },
      })
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/b' } })
      const newer = runtime.reload('alpha', { timeout: 5000 })
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      gateA.resolve()
      expect(await newer).toEqual([{ server: 'alpha', action: 'restarted', status: 'running' }])
      expect(linked.started()).toEqual(['alpha', 'alpha', 'alpha'])
      expect(runtime.pendingConfig()).toEqual([])
    } finally {
      gateA.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('keeps only the newest follow-up when another definition arrives while it waits', async () => {
    const enteredA = Promise.withResolvers<void>()
    const gateA = Promise.withResolvers<void>()
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }], {
      gate(_name, attempt) {
        if (attempt !== 2) return undefined
        enteredA.resolve()
        return gateA.promise
      },
    })
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport: linked.factory })
    try {
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/a' } })
      const reloadA = runtime.reload('alpha', { timeout: 5000 })
      await enteredA.promise
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/b' } })
      const reloadB = runtime.reload('alpha', { timeout: 5000 })
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/c' } })
      const reloadC = runtime.reload('alpha', { timeout: 5000 })
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      gateA.resolve()
      const restarted = [{ server: 'alpha', action: 'restarted', status: 'running' }]
      expect(await reloadA).toEqual(restarted)
      expect(await reloadB).toEqual(restarted)
      expect(await reloadC).toEqual(restarted)
      expect(linked.started()).toEqual(['alpha', 'alpha', 'alpha'])
      expect(runtime.pendingConfig()).toEqual([])
    } finally {
      gateA.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('removes an in-flight addition deleted before it applied', async () => {
    const enteredAdd = Promise.withResolvers<void>()
    const gateAdd = Promise.withResolvers<void>()
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }], {
      gate(_name, attempt) {
        if (attempt !== 1) return undefined
        enteredAdd.resolve()
        return gateAdd.promise
      },
    })
    const runtime = await createHostMcpRuntime({}, { transport: linked.factory })
    try {
      expect(runtime.observeConfig({ alpha: ENDPOINT })).toEqual([
        { family: 'mcp', kind: 'added', server: 'alpha' },
      ])
      const added = runtime.reload('alpha', { timeout: 5000 })
      await enteredAdd.promise
      expect(runtime.observeConfig({})).toEqual([])
      const removedAll = runtime.reload(undefined, { timeout: 5000 })
      const removedNamed = runtime.reload('alpha', { timeout: 5000 })
      expect(linked.started()).toEqual(['alpha'])
      gateAdd.resolve()
      expect(await added).toEqual([{ server: 'alpha', action: 'started', status: 'running' }])
      const removed = [{ server: 'alpha', action: 'removed', status: 'closed' }]
      expect(await removedAll).toEqual(removed)
      expect(await removedNamed).toEqual(removed)
      expect(runtime.listServers()).toEqual([])
      expect(runtime.pendingConfig()).toEqual([])
      expect(linked.started()).toEqual(['alpha'])
      expect(linked.servers()[0].closes()).toBe(1)
    } finally {
      gateAdd.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('never applies a newer observed configuration without a reload request', async () => {
    const enteredA = Promise.withResolvers<void>()
    const gateA = Promise.withResolvers<void>()
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }], {
      gate(_name, attempt) {
        if (attempt !== 2) return undefined
        enteredA.resolve()
        return gateA.promise
      },
    })
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport: linked.factory })
    try {
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/a' } })
      const reloadA = runtime.reload('alpha', { timeout: 5000 })
      await enteredA.promise
      runtime.observeConfig({ alpha: { ...ENDPOINT, url: 'https://example.test/b' } })
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      gateA.resolve()
      expect(await reloadA).toEqual([{ server: 'alpha', action: 'restarted', status: 'running' }])
      expect(runtime.pendingConfig()).toEqual([
        { family: 'mcp', kind: 'modified', server: 'alpha' },
      ])
      expect(linked.started()).toEqual(['alpha', 'alpha'])
      expect(await runtime.reload('alpha', { timeout: 5000 })).toEqual([
        { server: 'alpha', action: 'restarted', status: 'running' },
      ])
      expect(runtime.pendingConfig()).toEqual([])
      expect(linked.started()).toEqual(['alpha', 'alpha', 'alpha'])
    } finally {
      gateA.resolve()
      await shutdown(runtime, linked.servers())
    }
  })

  it('starts every configured server and retains one that cannot start', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const transport: McpTransportFactory = (launch) => {
      if (launch.name === 'broken') throw new Error('cannot start broken')
      return factoryOf([alpha])(launch)
    }
    const runtime = await createHostMcpRuntime({ broken: ENDPOINT, alpha: ENDPOINT }, { transport })
    try {
      const message: unknown = expect.stringContaining('connection failed')
      expect(runtime.listServers()).toEqual([
        { name: 'alpha', status: 'running' },
        {
          name: 'broken',
          status: 'failed',
          error: {
            code: 'mcp_unavailable',
            message,
            data: { reason: 'mcp_start_failed', server: 'broken' },
          },
        },
      ])
      expect((await runtime.listTools('alpha')).map(nameOf)).toEqual(['echo'])
      await expect(runtime.listTools('broken')).rejects.toMatchObject({
        code: 'mcp_unavailable',
        data: {
          reason: 'mcp_start_failed',
          server: 'broken',
          cause: { code: 'mcp_unavailable' },
        },
      })
      // An unconfigured name is a broken request, never a server to start.
      await expect(runtime.listTools('nobody')).rejects.toMatchObject({
        code: 'bad_frame',
        data: { reason: 'invalid_params', unknown: ['nobody'], known: ['alpha', 'broken'] },
      })
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('retains a missing environment variable as that server’s start failure', async () => {
    let started = 0
    const transport: McpTransportFactory = () => {
      started += 1
      throw new Error('a launch with a missing variable must not reach the transport')
    }
    const runtime = await createHostMcpRuntime(
      { secret: { ...ENDPOINT, headers: { Authorization: 'Bearer ${MISSING_TOKEN}' } } },
      { environment: {}, transport },
    )
    try {
      expect(started).toBe(0)
      const message: unknown = expect.stringContaining('required header variable is missing')
      expect(runtime.listServers()).toEqual([
        {
          name: 'secret',
          status: 'failed',
          error: {
            code: 'upstream_error',
            message,
            data: {
              reason: 'mcp_env_missing',
              server: 'secret',
              field: 'headers',
            },
          },
        },
      ])
    } finally {
      await shutdown(runtime, [])
    }
  })

  it('answers the current catalog every time, never a held one', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      expect((await runtime.listTools('alpha')).map(nameOf)).toEqual(['echo'])
      alpha.server.registerTool('late', { description: 'Registered after the first walk' }, () => ({
        content: [{ type: 'text', text: 'late' }],
      }))
      expect((await runtime.listTools('alpha')).map(nameOf)).toEqual(['echo', 'late'])
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('passes arguments through and keeps a tool-level error a successful call', async () => {
    const alpha = await linkServer('alpha', (server: McpServer) => {
      registerEcho(server)
      server.registerTool('rejects', { description: 'Reports a tool-level error' }, () => ({
        content: [{ type: 'text', text: 'boom' }],
        isError: true,
      }))
    })
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      expect(
        textsOf(await runtime.callTool('alpha', 'echo', { message: 'hi' }, { timeout: 2000 })),
      ).toEqual(['{"message":"hi"}'])
      const rejected = await runtime.callTool('alpha', 'rejects', {}, { timeout: 2000 })
      expect(rejected).toMatchObject({ isError: true })
      expect(textsOf(rejected)).toEqual(['boom'])
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('calls an unknown tool as the upstream error it is', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      await expect(
        runtime.callTool('alpha', 'missing', {}, { timeout: 2000 }),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'mcp_call_failed', server: 'alpha' },
      })
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('requires a positive whole millisecond budget before it calls anything', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      for (const timeout of [0, -1, 1.5, Number.NaN]) {
        // oxlint-disable-next-line no-await-in-loop -- test each refusal before making the next call on the same link
        await expect(runtime.callTool('alpha', 'echo', {}, { timeout })).rejects.toMatchObject({
          code: 'bad_frame',
          data: { reason: 'invalid_arguments', field: 'timeout' },
        })
      }
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('cancels the upstream call when the budget expires', async () => {
    const alpha = await linkServer('alpha', (server: McpServer) => registerHang(server))
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      await expect(runtime.callTool('alpha', 'hang', {}, { timeout: 25 })).rejects.toMatchObject({
        code: 'timeout',
        data: { reason: 'deadline', deadline_ms: 25, server: 'alpha', tool: 'hang' },
      })
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('cancels on the caller signal and never turns that into a success', async () => {
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>()
    const alpha = await linkServer('alpha', (server: McpServer) =>
      registerHang(server, markStarted),
    )
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      const abort = new AbortController()
      const pending = runtime.callTool(
        'alpha',
        'hang',
        {},
        {
          timeout: 2000,
          signal: abort.signal,
        },
      )
      await started
      abort.abort()
      await expect(pending).rejects.toMatchObject({
        code: 'cancelled',
        data: { reason: 'cancelled', server: 'alpha', tool: 'hang' },
      })
      // A signal that was already aborted refuses before the request is sent.
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        runtime.callTool('alpha', 'echo', {}, { timeout: 2000, signal: preAborted.signal }),
      ).rejects.toMatchObject({ code: 'cancelled', data: { reason: 'cancelled' } })
    } finally {
      await shutdown(runtime, [alpha])
    }
  })

  it('closes every server once and refuses further work', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const beta = await linkServer('beta', registerEcho)
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT, beta: ENDPOINT },
      { transport: factoryOf([alpha, beta]) },
    )
    try {
      await runtime.close()
      expect([alpha.closes(), beta.closes()]).toEqual([1, 1])
      await runtime.close()
      expect([alpha.closes(), beta.closes()]).toEqual([1, 1])
      expect(runtime.listServers()).toEqual([
        { name: 'alpha', status: 'closed' },
        { name: 'beta', status: 'closed' },
      ])
      await expect(runtime.listTools('alpha')).rejects.toMatchObject({
        code: 'mcp_unavailable',
        data: { reason: 'mcp_stopped', server: 'alpha' },
      })
    } finally {
      await shutdown(runtime, [alpha, beta])
    }
  })

  it('never retries a failed server on access', async () => {
    let attempts = 0
    const transport: McpTransportFactory = () => {
      attempts += 1
      throw new Error('down')
    }
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport, environment: {} })
    try {
      await expect(runtime.listTools('alpha')).rejects.toMatchObject({
        code: 'mcp_unavailable',
        data: { reason: 'mcp_start_failed', server: 'alpha' },
      })
      await expect(runtime.listTools('alpha')).rejects.toMatchObject({
        code: 'mcp_unavailable',
      })
      await expect(runtime.describeTool('alpha', 'echo')).rejects.toMatchObject({
        code: 'mcp_unavailable',
      })
      await expect(runtime.readResource('alpha', 'doc:///x')).rejects.toMatchObject({
        code: 'mcp_unavailable',
      })
      // A read is not a hidden reload: one attempt happened, at startup.
      expect(attempts).toBe(1)
    } finally {
      await shutdown(runtime, [])
    }
  })

  it('enumerates every resource and reads one exactly, without paging it', async () => {
    const alpha = await linkServer('alpha', (server: McpServer) => {
      registerEcho(server)
      server.registerResource('doc', 'doc:///one', { mimeType: 'text/plain' }, () => ({
        contents: [{ uri: 'doc:///one', mimeType: 'text/plain', text: 'one\ntwo' }],
      }))
      server.registerResource(
        'templated',
        new ResourceTemplate('file:///{path}', { list: undefined }),
        { mimeType: 'text/plain' },
        (uri) => ({ contents: [{ uri: uri.href, text: 'templated' }] }),
      )
    })
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    try {
      const listing = await runtime.listResources('alpha')
      expect(listing.resources).toHaveLength(1)
      expect(listing.resources[0]).toMatchObject({ uri: 'doc:///one', name: 'doc' })
      expect(listing.templates[0]).toMatchObject({ uriTemplate: 'file:///{path}' })
      // The upstream answer is complete and unpaged: the runtime decides no page.
      const answer = await runtime.readResource('alpha', 'doc:///one')
      expect(answer).toMatchObject({
        contents: [{ uri: 'doc:///one', mimeType: 'text/plain', text: 'one\ntwo' }],
      })
    } finally {
      await shutdown(runtime, [alpha])
    }
  })
})
