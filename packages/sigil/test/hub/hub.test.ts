import { createServer } from 'node:http'

import { describe, expect, it } from 'vitest'

import { SigilHub } from '#sigil/hub/hub'
import {
  CLOSE_NAME_CONFLICT,
  CLOSE_REPLACED,
  CLOSE_SHUTDOWN,
  METHOD_NODE_PING,
  SIGIL_WS_PATH,
} from '#sigil/protocol.gen'
import { parseTrustedKeys } from '#sigil/sigil/auth'
import { connectFakeNode, keypair, recordingLogger, waitFor } from '#sigil/testing'

import type { SigilHubOptions } from '#sigil/hub/hub'
import type { NodeReplacement } from '#sigil/sigil/registry'
import type { FakeNode, FakeNodeOptions, KeyMaterial, LogLine } from '#sigil/testing'

interface ServedHub {
  readonly hub: SigilHub
  readonly url: string
  readonly logs: LogLine[]
  close(): Promise<void>
}

const nodes: FakeNode[] = []

async function serve(
  options: { readonly keys?: KeyMaterial | readonly KeyMaterial[] } = {},
): Promise<ServedHub> {
  const keys = options.keys ?? keypair()
  const keyList = 'publicKey' in keys ? [keys] : keys
  const trusted = parseTrustedKeys(
    keyList.map((key, index) => ({
      name: index === 0 ? 'alpha' : `alpha-${index}`,
      key: key.publicKey,
    })),
  )
  const logs: LogLine[] = []
  const hub = new SigilHub({
    trusted,
    heartbeat: { pingIntervalMs: 1_000, pongTimeoutMs: 5_000 },
    now: () => new Date(),
    log: recordingLogger(logs),
  } satisfies SigilHubOptions)
  const server = createServer()
  server.on('upgrade', (request, socket, head) => hub.handleUpgrade(request, socket, head))
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
  return {
    hub,
    logs,
    url: `ws://127.0.0.1:${address.port}${SIGIL_WS_PATH}`,
    async close() {
      await hub.close()
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    },
  }
}

function connect(
  served: ServedHub,
  keys: KeyMaterial,
  options: { nodeId?: string; name?: string; answer?: FakeNodeOptions['answer'] } = {},
): FakeNode {
  const node = connectFakeNode({
    url: served.url,
    keys,
    ...(options.nodeId === undefined ? {} : { nodeId: options.nodeId }),
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.answer === undefined ? {} : { answer: options.answer }),
  })
  nodes.push(node)
  return node
}

describe('SigilHub', () => {
  it('routes a request by registry name and removes the link on close', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const node = connect(served, keys)
      await node.welcome
      await waitFor(() => served.hub.acceptedCount() === 1)
      expect(served.hub.registry.findByName('alpha')?.node_id).toBe(node.nodeId)
      expect(served.hub.linkFor(node.nodeId)?.nodeId).toBe(node.nodeId)

      await expect(served.hub.request('alpha', METHOD_NODE_PING, {})).resolves.toEqual({})
      expect(node.requests.map((request) => request.method)).toEqual([METHOD_NODE_PING])

      node.close()
      await waitFor(() => served.hub.acceptedCount() === 0)
      expect(served.hub.linkFor(node.nodeId)).toBeUndefined()
      expect(served.hub.registry.findByName('alpha')?.status).toBe('offline')
    } finally {
      await served.close()
    }
  })

  it('rejects a second online node under the same trusted alias with 4007', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const first = connect(served, keys, { nodeId: 'node-a', name: 'alpha' })
      await first.welcome
      // The trusted alias, not hello.name, is the registry name. Reusing the
      // same key under a different node_id is therefore the only way to ask
      // for a name another online node holds.
      const second = connect(served, keys, { nodeId: 'node-b', name: 'alpha' })
      await expect(second.closed).resolves.toMatchObject({ code: CLOSE_NAME_CONFLICT })
      expect(served.hub.linkFor('node-a')).toBeDefined()
      expect(served.hub.linkFor('node-b')).toBeUndefined()
    } finally {
      await served.close()
    }
  })

  it('replaces the same node identity with 4003 and emits the close', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await first.welcome
      const firstClose = first.closed
      const second = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await second.welcome
      await expect(firstClose).resolves.toMatchObject({ code: CLOSE_REPLACED })
      await waitFor(() => served.hub.linkFor('node-1')?.nodeId === 'node-1')
      await waitFor(() => served.hub.acceptedCount() === 1)
      expect(served.hub.registry.findByName('alpha')?.status).toBe('online')
    } finally {
      await served.close()
    }
  })

  it('delivers notices and offline-name replacements to listeners', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    const notices: string[] = []
    const replacements: NodeReplacement[] = []
    const closed: string[] = []
    served.hub.onNotify((_link, notice) => notices.push(notice.kind))
    served.hub.onIdentityReplaced((replacement) => replacements.push(replacement))
    served.hub.onClosed((link) => closed.push(String(link.nodeId)))
    try {
      const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await first.welcome
      first.send({ type: 'notify', kind: 'mcp_idle_stopped', data: {} })
      await waitFor(() => notices.length === 1)
      expect(notices).toEqual(['mcp_idle_stopped'])

      first.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      const second = connect(served, keys, { nodeId: 'node-2', name: 'alpha' })
      await second.welcome
      await waitFor(() => replacements.length === 1)
      expect(replacements[0]).toMatchObject({
        name: 'alpha',
        previousNodeId: 'node-1',
        nodeId: 'node-2',
      })
      expect(closed).toContain('node-1')
    } finally {
      await served.close()
    }
  })

  it('reports every admitted link, including a reconnect', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    const admitted: string[] = []
    const stop = served.hub.onAdmitted((link) => admitted.push(String(link.nodeId)))
    try {
      const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await first.welcome
      await waitFor(() => admitted.length === 1)
      expect(admitted).toEqual(['node-1'])
      // The listener runs once the link is addressable, so a host may use it to
      // resume work parked on the node that just came back.
      await expect(served.hub.request('alpha', METHOD_NODE_PING, {})).resolves.toEqual({})

      first.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      const second = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await second.welcome
      await waitFor(() => admitted.length === 2)
      expect(admitted).toEqual(['node-1', 'node-1'])

      stop()
      second.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      const third = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await third.welcome
      expect(admitted).toHaveLength(2)
    } finally {
      await served.close()
    }
  })

  it('closes every accepted link once and is idempotent', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
    await first.welcome
    // A second node cannot share the trusted alias, so use another name by
    // admitting it directly through a second hub test would be redundant.
    const firstClosed = first.closed
    await served.hub.close()
    await expect(firstClosed).resolves.toMatchObject({ code: CLOSE_SHUTDOWN })
    expect(served.hub.acceptedCount()).toBe(0)
    await served.hub.close()
  })

  it('fails a request with node_unknown or node_offline before the wire', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      await expect(served.hub.request('missing', METHOD_NODE_PING, {})).rejects.toMatchObject({
        code: 'node_unknown',
        delivery: 'unsent',
      })
      const node = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await node.welcome
      node.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      await expect(served.hub.request('alpha', METHOD_NODE_PING, {})).rejects.toMatchObject({
        code: 'node_offline',
        delivery: 'unsent',
      })
    } finally {
      await served.close()
    }
  })

  it('refuses a binding for a different node id without sending or retrying', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await first.welcome

      // The alias is online under node-1: a binding for node-2 must fail before
      // any frame reaches the live alias holder.
      await expect(
        served.hub.request(
          'alpha',
          METHOD_NODE_PING,
          {},
          {
            binding: { node_id: 'node-2' },
          },
        ),
      ).rejects.toMatchObject({ code: 'node_offline', delivery: 'unsent' })
      expect(first.requests).toEqual([])
      expect(first.cancels).toEqual([])

      // After node-1 goes offline, node-2 replaces the alias. A request still
      // bound to node-1 must not be retried against node-2.
      first.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      const second = connect(served, keys, { nodeId: 'node-2', name: 'alpha' })
      await second.welcome
      await expect(
        served.hub.request(
          'alpha',
          METHOD_NODE_PING,
          {},
          {
            binding: { node_id: 'node-1' },
          },
        ),
      ).rejects.toMatchObject({ code: 'node_offline', delivery: 'unsent' })
      expect(second.requests).toEqual([])
      expect(second.cancels).toEqual([])
    } finally {
      await served.close()
    }
  })

  it('never resends a failed bound call to a replacement identity', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const first = connect(served, keys, {
        nodeId: 'node-1',
        name: 'alpha',
        answer: () => {},
      })
      await first.welcome
      const pending = served.hub.request(
        'alpha',
        METHOD_NODE_PING,
        {},
        {
          binding: { node_id: 'node-1' },
          deadlineMs: 30_000,
        },
      )
      await waitFor(() => first.requests.length === 1)
      const failed = expect(pending).rejects.toMatchObject({
        code: 'node_offline',
        delivery: 'sent',
      })

      first.close()
      await failed
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')
      const second = connect(served, keys, { nodeId: 'node-2', name: 'alpha' })
      await second.welcome
      expect(second.requests).toEqual([])
    } finally {
      await served.close()
    }
  })

  it('allows a bound request after the same node id reconnects', async () => {
    const keys = keypair()
    const served = await serve({ keys })
    try {
      const first = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await first.welcome
      first.close()
      await waitFor(() => served.hub.registry.findByName('alpha')?.status === 'offline')

      const second = connect(served, keys, { nodeId: 'node-1', name: 'alpha' })
      await second.welcome
      const binding = {
        node_id: 'node-1',
        workspace: 'proj',
        registration: 'reg-1',
      }
      await expect(served.hub.request('alpha', METHOD_NODE_PING, {}, { binding })).resolves.toEqual(
        {},
      )
      expect(second.requests).toHaveLength(1)
      expect(second.requests[0].binding).toEqual(binding)
    } finally {
      await served.close()
    }
  })
})
