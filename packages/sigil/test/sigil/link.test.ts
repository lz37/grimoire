import { sign } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CAPABILITY_SHELL_SESSION_BASH,
  CLOSE_NAME_CONFLICT,
  CLOSE_REPLACED,
  CLOSE_UNAUTHORIZED,
  METHOD_COMMAND_REPLY,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_NODE_PING,
  METHOD_SHELL_RELEASE,
  METHOD_SHELL_RUN,
  NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_CHANNEL_CLOSED,
  NOTIFY_COMMAND_REQUEST,
  NOTIFY_MCP_IDLE_STOPPED,
  PROTOCOL_VERSION,
} from '#sigil/protocol.gen'
import { parseTrustedKeys } from '#sigil/sigil/auth'
import { decodeCommandNotice } from '#sigil/sigil/frame'
import { MAX_IN_FLIGHT_REQUESTS } from '#sigil/sigil/link'
import { connectFakeNode, keypair, sleep, startSigil, waitFor } from '#sigil/testing'

import type { Request as NodeRequest } from '#sigil/protocol.gen'
import type { TrustedKey } from '#sigil/sigil/auth'
import type { NodeNotice } from '#sigil/sigil/frame'
import type { HeartbeatBudget } from '#sigil/sigil/link'
import type {
  FakeNode,
  FakeNodeOptions,
  KeyMaterial,
  SigilHarness,
  SigilHarnessOptions,
} from '#sigil/testing'

const harnesses: SigilHarness[] = []
const nodes: FakeNode[] = []

/** Trust list for one identity, under the alias configuration gives it. */
function trust(name: string, keys: KeyMaterial): TrustedKey[] {
  return parseTrustedKeys([{ name, key: keys.publicKey }])
}

/** Start a link server whose heartbeat is short enough for a test to watch. */
async function serving(
  heartbeat: HeartbeatBudget,
  trusted: readonly TrustedKey[],
  onNotify?: SigilHarnessOptions['onNotify'],
): Promise<SigilHarness> {
  const served = await startSigil({
    heartbeat,
    trusted,
    ...(onNotify === undefined ? {} : { onNotify }),
  })
  harnesses.push(served)
  return served
}

/** Connect one fake node and track it for teardown. */
function connect(options: FakeNodeOptions): FakeNode {
  const created = connectFakeNode(options)
  nodes.push(created)
  return created
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map(async (served) => served.close()))
  for (const node of nodes.splice(0)) node.close()
})

/**
 * Socket-level behaviour of one node link.
 *
 * These tests use a real HTTP server, a real `ws` server, and a real client that
 * signs the real auth payload, because the properties under test — takeover
 * ordering, the stale close of a replaced socket, and the heartbeat watchdog —
 * are decided by transport events and timers, not by pure functions.
 */
describe('node link over a real socket', () => {
  it('advertises the configured heartbeat and publishes the node online', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 40, pongTimeoutMs: 90 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys, nodeId: 'node-1', name: 'alpha' })

    const welcome = await node.welcome
    expect(welcome).toMatchObject({
      type: 'welcome',
      node_id: 'node-1',
      protocol_version: PROTOCOL_VERSION,
      heartbeat: { ping_interval_ms: 40, pong_timeout_ms: 90 },
    })
    expect(sigil.registry.findByName('alpha')).toMatchObject({
      node_id: 'node-1',
      status: 'online',
    })
    expect(sigil.links.get('node-1')?.nodeId).toBe('node-1')
  })

  it('replaces a live link for the same node_id with 4003 and keeps the replacement online', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const first = connect({
      url: sigil.url,
      keys,
      answer: () => {},
      capabilities: [CAPABILITY_SHELL_SESSION_BASH],
    })
    await first.welcome
    const replaced = sigil.links.get('node-1')
    expect(replaced?.supports(CAPABILITY_SHELL_SESSION_BASH)).toBe(true)
    // A request the old link is still waiting for must not survive the takeover.
    const abandoned = expect(replaced!.ping(30_000)).rejects.toMatchObject({
      code: 'node_offline',
      delivery: 'sent',
    })

    const second = connect({ url: sigil.url, keys })
    await second.welcome
    await abandoned

    expect(await first.closed).toEqual({ code: CLOSE_REPLACED, reason: 'replaced' })
    // Wait until the server has processed the loser's close. If a stale close
    // could still mutate the registry, this is the instant it would happen.
    await waitFor(() => sigil.acceptedCount() === 1)
    expect(sigil.registry.findByName('alpha')?.status).toBe('online')
    const live = sigil.links.get('node-1')
    expect(live).not.toBe(replaced)
    expect(live?.nodeId).toBe('node-1')
    expect(live?.generation).not.toBe(replaced?.generation)
    expect(live?.supports(CAPABILITY_SHELL_SESSION_BASH)).toBe(false)
    expect(replaced?.supports(CAPABILITY_SHELL_SESSION_BASH)).toBe(false)

    // The replacement is the live link: the next ping goes to the new socket.
    await expect(sigil.links.get('node-1')!.ping(1000)).resolves.toBeUndefined()
    expect(second.requests).toHaveLength(1)
    expect(first.requests).toHaveLength(1)
  })

  it('refuses a different node_id that asks for a name an online node holds', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const first = connect({ url: sigil.url, keys, nodeId: 'node-1', name: 'alpha' })
    await first.welcome
    // Both connections present the same configured key, so both resolve to the
    // alias `alpha`; the self-report is irrelevant to that. A second node_id
    // cannot take an alias an online node already holds.
    const second = connect({ url: sigil.url, keys, nodeId: 'node-2', name: 'gamma' })

    expect(await second.closed).toEqual({ code: CLOSE_NAME_CONFLICT, reason: 'name_conflict' })
    expect(sigil.registry.findByName('alpha')?.node_id).toBe('node-1')
    expect(sigil.registry.findByName('gamma')).toBeUndefined()
    expect(sigil.registry.get('node-2')).toBeUndefined()
    expect(sigil.links.get('node-1')).toBeDefined()
  })

  it('addresses nodes by their configured alias, not by their self-reported name', async () => {
    const owner = keypair()
    const other = keypair()
    const sigil = await serving(
      { pingIntervalMs: 1000, pongTimeoutMs: 5000 },
      parseTrustedKeys([
        { name: 'workstation', key: owner.publicKey },
        { name: 'build-box', key: other.publicKey },
      ]),
    )
    // Two nodes that both call themselves `alpha`: only configuration decides
    // their addresses, so the self-reported name never appears in the registry.
    const first = connect({ url: sigil.url, keys: owner, nodeId: 'node-1', name: 'alpha' })
    const second = connect({ url: sigil.url, keys: other, nodeId: 'node-2', name: 'alpha' })
    await first.welcome
    await second.welcome

    expect(sigil.registry.findByName('alpha')).toBeUndefined()
    expect(sigil.registry.findByName('workstation')?.node_id).toBe('node-1')
    expect(sigil.registry.findByName('build-box')?.node_id).toBe('node-2')
  })

  it('refuses a peer whose key is not trusted', async () => {
    const trustedKeys = keypair()
    const stranger = keypair()
    const sigil = await serving(
      { pingIntervalMs: 1000, pongTimeoutMs: 5000 },
      trust('alpha', trustedKeys),
    )
    const node = connect({ url: sigil.url, keys: stranger, pubkey: stranger.publicKey })

    expect(await node.closed).toEqual({ code: CLOSE_UNAUTHORIZED, reason: 'unauthorized' })
    expect(sigil.registry.list()).toEqual([])
  })

  it('refuses a trusted key whose owner cannot sign the challenge', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const retention = { idle_ttl_ms: 1_234, max_lifetime_ms: 5_678 }
    const node = connect({
      url: sigil.url,
      keys,
      resultRetention: retention,
      signedPayload: () => sign(null, Buffer.from('not the challenge'), keys.privateKey),
    })

    expect(await node.closed).toEqual({ code: CLOSE_UNAUTHORIZED, reason: 'unauthorized' })
    expect(sigil.registry.list()).toEqual([])
    expect(sigil.registry.resultRetention('node-1')).toBeUndefined()
  })

  it('publishes the advertised retention only after the authenticated hello is admitted', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const retention = { idle_ttl_ms: 1_234, max_lifetime_ms: 5_678 }
    const node = connect({ url: sigil.url, keys, resultRetention: retention })
    await node.welcome

    expect(sigil.registry.resultRetention('node-1')).toEqual(retention)
    expect(sigil.registry.get('node-1')).not.toHaveProperty('result_retention')

    node.close()
    await waitFor(() => sigil.registry.findByName('alpha')?.status === 'offline')
    expect(sigil.registry.resultRetention('node-1')).toBeUndefined()
  })

  it('drops a peer that stops answering pings and fails its pending requests', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 20, pongTimeoutMs: 60 }, trust('alpha', keys))
    // `autoPong: false` is the wedged peer: the socket stays open, nothing answers.
    const node = connect({ url: sigil.url, keys, autoPong: false, answer: () => {} })
    await node.welcome
    const link = sigil.links.get('node-1')
    expect(link).toBeDefined()
    const inFlight = expect(link!.ping(30_000)).rejects.toMatchObject({
      code: 'node_offline',
      delivery: 'sent',
    })

    expect(await node.closed).toEqual({ code: 1006, reason: '' })
    await inFlight
    await waitFor(() => sigil.registry.findByName('alpha')?.status === 'offline')
    expect(sigil.links.get('node-1')).toBeUndefined()
    expect(node.pongs()).toBeGreaterThan(0)
  })

  it('keeps answering nodes online across many heartbeat intervals', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 15, pongTimeoutMs: 60 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys })
    await node.welcome

    await sleep(200)
    expect(node.pongs()).toBeGreaterThanOrEqual(2)
    expect(sigil.registry.findByName('alpha')?.status).toBe('online')
    expect(sigil.links.get('node-1')?.nodeId).toBe('node-1')
  })

  it('refuses the request after the in-flight cap instead of queueing it', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys, answer: () => {} })
    await node.welcome
    const link = sigil.links.get('node-1')!

    const inFlight = Array.from({ length: MAX_IN_FLIGHT_REQUESTS }, () => {
      return link.ping(30_000).then(
        () => 'answered',
        (error: unknown) => error,
      )
    })
    await waitFor(() => link.pendingCount === MAX_IN_FLIGHT_REQUESTS)
    await expect(link.request(METHOD_NODE_PING, {}, { deadlineMs: 30_000 })).rejects.toMatchObject({
      code: 'overloaded',
      delivery: 'unsent',
    })
    expect(link.pendingCount).toBe(MAX_IN_FLIGHT_REQUESTS)

    // A CLI reply cannot wait for an ordinary request slot: those calls may
    // all be shells waiting for their replies before they can release a slot.
    const params = { channel: 'shell-1', id: '0', stdout: 'ok\n', stderr: '', exit_code: 0 }
    const reply = link.request(METHOD_COMMAND_REPLY, params, { deadlineMs: 5000 })
    await waitFor(() => node.requests.some((request) => request.method === METHOD_COMMAND_REPLY))
    const received = node.requests.find((request) => request.method === METHOD_COMMAND_REPLY)!
    expect(received.params).toEqual(params)
    node.send({ type: 'response', id: received.id, ok: true, result: {} })
    await expect(reply).resolves.toEqual({})

    const release = link.request(
      METHOD_SHELL_RELEASE,
      { session: 'incarnation' },
      {
        agent: 'owner',
        deadlineMs: 5000,
      },
    )
    await waitFor(() => node.requests.some((request) => request.method === METHOD_SHELL_RELEASE))
    const retired = node.requests.find((request) => request.method === METHOD_SHELL_RELEASE)!
    expect(retired).toMatchObject({ agent: 'owner', params: { session: 'incarnation' } })
    node.send({ type: 'response', id: retired.id, ok: true, result: {} })
    await expect(release).resolves.toEqual({})

    // Dropping the link fails every accepted request; none of them were replayed.
    node.close()
    await waitFor(() => link.pendingCount === 0)
    for (const outcome of await Promise.all(inFlight)) {
      expect(outcome).toMatchObject({ code: 'node_offline', delivery: 'sent' })
    }
    expect(node.requests).toHaveLength(MAX_IN_FLIGHT_REQUESTS + 2)
  })
})

describe('shell command notices', () => {
  it('decodes invocations and closes without granting a malformed invocation', () => {
    const data = { channel: 'shell-1', id: '2', command: 'targetcall', args: ['mcp', '--help'] }
    expect(decodeCommandNotice({ type: 'notify', kind: NOTIFY_COMMAND_REQUEST, data })).toEqual({
      kind: NOTIFY_COMMAND_REQUEST,
      data,
    })
    expect(
      decodeCommandNotice({
        type: 'notify',
        kind: NOTIFY_COMMAND_REQUEST,
        data: { ...data, args: ['mcp', {}] },
      }),
    ).toBeUndefined()
    expect(
      decodeCommandNotice({
        type: 'notify',
        kind: NOTIFY_COMMAND_CHANNEL_CLOSED,
        data: { channel: data.channel },
      }),
    ).toEqual({ kind: NOTIFY_COMMAND_CHANNEL_CLOSED, data: { channel: data.channel } })
    expect(
      decodeCommandNotice({
        type: 'notify',
        kind: NOTIFY_COMMAND_CANCELLED,
        data: { channel: data.channel, id: data.id },
      }),
    ).toEqual({ kind: NOTIFY_COMMAND_CANCELLED, data: { channel: data.channel, id: data.id } })
  })
})

describe('generic requests', () => {
  it('sends the method, params, deadline and audit labels the caller asked for', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys })
    await node.welcome
    const link = sigil.links.get('node-1')!

    const result = await link.request<{ ok: boolean }>(
      METHOD_FS_STAT,
      { path: '/tmp/a' },
      {
        deadlineMs: 2500,
        agent: 'agent-7f3',
        session: 'sess-2a1',
      },
    )

    expect(result).toEqual({})
    expect(node.requests).toHaveLength(1)
    expect(node.requests[0]).toMatchObject({
      type: 'request',
      method: METHOD_FS_STAT,
      params: { path: '/tmp/a' },
      agent: 'agent-7f3',
      session: 'sess-2a1',
      deadline_ms: 2500,
    })
    expect(node.requests[0]).not.toHaveProperty('binding')
    expect(node.requests[0].id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(link.pendingCount).toBe(0)
  })

  it('sends an optional binding and refuses a different node identity before the wire', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys })
    await node.welcome
    const link = sigil.links.get('node-1')!

    const binding = {
      node_id: 'node-1',
      workspace: 'proj',
      registration: 'reg-1',
    }
    await expect(
      link.request(METHOD_FS_STAT, { path: '/tmp/a' }, { deadlineMs: 2500, binding }),
    ).resolves.toEqual({})
    expect(node.requests).toHaveLength(1)
    expect(node.requests[0].binding).toEqual(binding)

    await expect(
      link.request(
        METHOD_FS_STAT,
        { path: '/tmp/a' },
        { deadlineMs: 2500, binding: { node_id: 'node-2' } },
      ),
    ).rejects.toMatchObject({ code: 'node_offline', delivery: 'unsent' })
    expect(node.requests).toHaveLength(1)
    expect(node.cancels).toEqual([])
  })

  it('streams events in order to the call that asked for them, then settles', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({
      url: sigil.url,
      keys,
      answer: (request) => {
        for (const seq of [1, 2, 3]) {
          node.send({
            type: 'event',
            id: request.id,
            stream: 'stdout',
            seq,
            data: `chunk ${seq}\n`,
          })
        }
        node.send({ type: 'response', id: request.id, ok: true, result: { exit_code: 0 } })
      },
    })
    await node.welcome

    const seen: string[] = []
    const result = await sigil.links
      .get('node-1')!
      .request<{ exit_code: number }>(
        METHOD_SHELL_RUN,
        { shell: 'bash', command: 'true', workdir: '/tmp', timeout_ms: 1000 },
        { deadlineMs: 5000, onEvent: (event) => seen.push(`${event.seq}:${event.data}`) },
      )

    expect(seen).toEqual(['1:chunk 1\n', '2:chunk 2\n', '3:chunk 3\n'])
    expect(result).toEqual({ exit_code: 0 })
  })

  it('the local deadline sends one cancel and ignores the late response', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    let asked: NodeRequest | undefined
    const node = connect({
      url: sigil.url,
      keys,
      answer: (request) => {
        asked = request
      },
    })
    await node.welcome
    const link = sigil.links.get('node-1')!

    await expect(
      link.request(METHOD_FS_READ, { path: '/tmp/a' }, { deadlineMs: 25 }),
    ).rejects.toMatchObject({ code: 'timeout', delivery: 'sent' })
    expect(link.pendingCount).toBe(0)
    await waitFor(() => node.cancels.length === 1)
    expect(node.cancels[0]).toMatchObject({
      type: 'cancel',
      id: asked!.id,
      reason: 'timeout',
    })

    // The node was only slow: its answer must not settle anything a second time.
    node.send({ type: 'response', id: asked!.id, ok: true, result: { late: true } })
    await waitFor(() =>
      sigil.logs.some((line) => line.message.includes(`unknown request ${asked!.id}`)),
    )
    expect(node.cancels).toHaveLength(1)
    expect(link.pendingCount).toBe(0)
  })

  it('a caller abort sends one cancel with reason cancelled', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    let asked: NodeRequest | undefined
    const node = connect({
      url: sigil.url,
      keys,
      answer: (request) => {
        asked = request
      },
    })
    await node.welcome
    const link = sigil.links.get('node-1')!
    const controller = new AbortController()

    const call = link.request(
      METHOD_SHELL_RUN,
      { command: 'sleep 30' },
      {
        deadlineMs: 30_000,
        signal: controller.signal,
      },
    )
    await waitFor(() => asked !== undefined)
    controller.abort()

    await expect(call).rejects.toMatchObject({ code: 'cancelled', delivery: 'sent' })
    await waitFor(() => node.cancels.length === 1)
    expect(node.cancels[0]).toMatchObject({
      type: 'cancel',
      id: asked!.id,
      reason: 'cancelled',
    })
    expect(link.pendingCount).toBe(0)
  })

  it('an already aborted call never reaches the wire', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({ url: sigil.url, keys })
    await node.welcome
    const controller = new AbortController()
    controller.abort()

    await expect(
      sigil.links.get('node-1')!.request(
        METHOD_FS_READ,
        { path: '/tmp/a' },
        {
          deadlineMs: 5000,
          signal: controller.signal,
        },
      ),
    ).rejects.toMatchObject({ code: 'cancelled', delivery: 'unsent' })

    expect(node.requests).toEqual([])
    expect(node.cancels).toEqual([])
  })

  it('a node failure reaches the caller with the node code, not upstream_error', async () => {
    const keys = keypair()
    const sigil = await serving({ pingIntervalMs: 1000, pongTimeoutMs: 5000 }, trust('alpha', keys))
    const node = connect({
      url: sigil.url,
      keys,
      answer: (request) => {
        node.send({
          type: 'response',
          id: request.id,
          ok: false,
          error: {
            code: 'shell_unavailable',
            message: 'pwsh is not installed',
            data: { delivery: 'unsent' },
          },
        })
      },
    })
    await node.welcome

    await expect(
      sigil.links.get('node-1')!.request(METHOD_SHELL_RUN, { shell: 'pwsh' }, { deadlineMs: 5000 }),
    ).rejects.toMatchObject({
      code: 'shell_unavailable',
      delivery: 'answered',
      data: { delivery: 'unsent' },
    })
    expect(node.cancels).toEqual([])
  })

  it('delivers a notice once and never settles a request with it', async () => {
    const notices: NodeNotice[] = []
    const keys = keypair()
    const sigil = await serving(
      { pingIntervalMs: 1000, pongTimeoutMs: 5000 },
      trust('alpha', keys),
      (_link, notice) => notices.push(notice),
    )
    // A node that leaves requests unanswered until the test answers them.
    const node = connect({ url: sigil.url, keys, answer: () => {} })
    await node.welcome
    const link = sigil.links.get('node-1')!
    let settled = false
    const ping = link.ping(10_000).finally(() => {
      settled = true
    })
    await waitFor(() => node.requests.length === 1)

    const notice: NodeNotice = {
      type: 'notify',
      kind: NOTIFY_MCP_IDLE_STOPPED,
      data: { workspace: 'proj', server: 'docs', idle_ms: 900_000 },
    }
    node.send(notice)
    await waitFor(() => notices.length === 1)
    expect(notices).toEqual([notice])
    expect(settled, 'a notice answers no request').toBe(false)

    node.send({ type: 'response', id: node.requests[0].id, ok: true, result: {} })
    await expect(ping).resolves.toBeUndefined()
    expect(notices, 'one notice is one delivery').toHaveLength(1)
  })
})
