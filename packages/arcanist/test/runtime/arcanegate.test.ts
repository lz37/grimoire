import {
  CAPABILITY_TRANSFER,
  METHOD_TRANSFER_ABORT,
  METHOD_TRANSFER_DESTINATION,
  METHOD_TRANSFER_SOURCE,
  REASON_ALREADY_EXISTS,
  SigilError,
  TRANSFER_CHUNK_BYTES,
} from 'sigil'
import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { prepareTransfer } from '#arcanist/runtime/arcanegate'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { Dispatch } from '#arcanist/runtime/dispatch'

import { rpcFixture } from '../support/rpc.js'
import { unusedWait } from '../support/wait.js'

import type {
  LinkRequestOptions,
  TransferDestinationParams,
  TransferLink,
  TransferSourceParams,
} from 'sigil'

import type { AgentAccess } from '#arcanist/domain/access'
import type { TransferInput } from '#arcanist/operations/arcanegate'
import type { RuntimePorts } from '#arcanist/runtime/types'

const worker = 'worker'
const defaults = {
  from: { target: 'ws:source', path: 'repo' },
  to: { target: 'ws:destination', path: 'incoming' },
} satisfies TransferInput
const allowed: AgentAccess = {
  permissions: {
    allow: [
      { kind: 'workspace', workspace: 'source' },
      { kind: 'workspace', workspace: 'destination' },
    ],
    deny: [],
  },
}

interface Relay {
  readonly link: TransferLink
  readonly end: AbortController
  readonly methods: string[]
  refuseCapability(): void
}

function relay(
  handler: (method: string, params: unknown, options: LinkRequestOptions) => unknown,
): Relay {
  const end = new AbortController()
  const methods: string[] = []
  let enabled = true
  const link: TransferLink = {
    generation: 1,
    lifetime: end.signal,
    supports: (feature) => enabled && feature === CAPABILITY_TRANSFER,
    async request<Result>(method: string, params: unknown, options: LinkRequestOptions) {
      methods.push(method)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mock transfer link answers each method with its fixed DTO
      return (await handler(method, params, options)) as Result
    },
  }
  return {
    link,
    end,
    methods,
    refuseCapability() {
      enabled = false
    },
  }
}

async function harness(
  source: Relay,
  destination: Relay,
  policy = allowed,
  beforeAgentUse?: RuntimePorts['beforeAgentUse'],
) {
  const access = new MemoryAgentAccessStore()
  await access.registerManaged(worker, policy)
  const catalog = new WorkspaceCatalog()
  catalog.upsert('read-node', 'read-id', {
    name: 'source',
    path: '/repo',
    registration: 'read-generation',
  })
  catalog.upsert('write-node', 'write-id', {
    name: 'destination',
    path: 'C:\\src',
    registration: 'write-generation',
  })
  const nodeIds: Readonly<Record<string, string>> = {
    'read-node': 'read-id',
    'write-node': 'write-id',
  }
  const links = new Map([
    ['read-id', source.link],
    ['write-id', destination.link],
  ])
  const ports: RuntimePorts = {
    access,
    registry: {
      async list() {
        return []
      },
      async info() {
        return undefined
      },
      aliases: () => Object.keys(nodeIds),
      nodeId: (alias) => nodeIds[alias],
    },
    rpc: rpcFixture(() => {
      throw new Error('transfer must not use an alias-routed RPC')
    }),
    global: {
      async list() {
        return []
      },
      async read() {
        return { body: '', updatedAt: 0 }
      },
      async write() {
        return { updatedAt: 0 }
      },
      async delete() {},
    },
    wait: unusedWait,
    ...(beforeAgentUse === undefined ? {} : { beforeAgentUse }),
    image: {
      async read() {
        throw new Error('transfer must not use the image port')
      },
    },
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const original = new AbortController()
  const run = new AbortController()
  const call = { agentId: worker, signal: original.signal, log: () => {} }
  const dispatch = new Dispatch(ports, catalog, call)
  return {
    access,
    catalog,
    links,
    original,
    run,
    prepare(input: TransferInput = defaults) {
      return prepareTransfer(input, {
        dispatch,
        locator: catalog,
        link: (id) => links.get(id),
        agent: worker,
        signal: original.signal,
        access: access.get(worker),
      })
    },
  }
}

function sourceOf(entries: readonly { readonly path: string; readonly body: Buffer }[]) {
  let next = -1
  const pulls: number[] = []
  const peer = relay((method, params, options) => {
    if (method === METHOD_TRANSFER_ABORT) return {}
    expect(method).toBe(METHOD_TRANSFER_SOURCE)
    expect(options.binding).toEqual({
      node_id: 'read-id',
      workspace: 'source',
      registration: 'read-generation',
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mock peer decodes the protocol params it asserts
    const { action } = params as TransferSourceParams
    switch (action.op) {
      case 'open':
        return {
          kind: 'opened',
          root_kind: 'directory',
          gitignore: 'disabled',
          entries: entries.length + 1,
        }
      case 'next': {
        next += 1
        if (next === 0) return { kind: 'entry', entry: { kind: 'directory', path: [] } }
        const entry = entries[next - 1]
        return entry === undefined
          ? { kind: 'done' }
          : {
              kind: 'entry',
              entry: { kind: 'file', path: [entry.path], bytes: entry.body.length, version: 'v1' },
            }
      }
      case 'chunk': {
        pulls.push(action.offset)
        const { body } = entries[next - 1]
        return {
          kind: 'chunk',
          chunk: {
            offset: action.offset,
            base64: body
              .subarray(action.offset, action.offset + TRANSFER_CHUNK_BYTES)
              .toString('base64'),
          },
        }
      }
      case 'seal':
        return { kind: 'sealed' }
    }
    throw new Error('unexpected transfer source action')
  })
  return { ...peer, pulls }
}

interface Hooks {
  readonly write?: (options: LinkRequestOptions) => Promise<void>
  readonly beforePublish?: () => void
  readonly afterPublish?: (path: string) => void
  readonly onEntry?: (path: string) => void
}

function destinationOf(hooks: Hooks = {}) {
  const committed = new Map<string, Buffer>()
  let path = ''
  let staged: Buffer[] = []
  let written = 0
  let aborts = 0
  const peer = relay(async (method, params, options) => {
    if (method === METHOD_TRANSFER_ABORT) {
      staged = []
      aborts += 1
      return {}
    }
    expect(method).toBe(METHOD_TRANSFER_DESTINATION)
    expect(options.binding).toEqual({
      node_id: 'write-id',
      workspace: 'destination',
      registration: 'write-generation',
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mock peer decodes the protocol params it asserts
    const { action } = params as TransferDestinationParams
    switch (action.op) {
      case 'open':
        return { kind: 'opened' }
      case 'entry': {
        if (action.entry.kind === 'directory') return { kind: 'directory', created: false }
        path = action.entry.path.join('/')
        hooks.onEntry?.(path)
        staged = []
        written = 0
        return { kind: 'ready' }
      }
      case 'chunk': {
        await hooks.write?.(options)
        const bytes = Buffer.from(action.chunk.base64, 'base64')
        staged.push(bytes)
        written += bytes.length
        return { kind: 'written', offset: written }
      }
      case 'seal':
        hooks.beforePublish?.()
        return { kind: 'sealed' }
      case 'publish':
        committed.set(path, Buffer.concat(staged))
        hooks.afterPublish?.(path)
        return { kind: 'published' }
    }
    throw new Error('unexpected transfer destination action')
  })
  return {
    ...peer,
    committed,
    get aborts() {
      return aborts
    },
  }
}

const small = [
  { path: 'first', body: Buffer.from([0, 10, 255]) },
  { path: 'second', body: Buffer.alloc(0) },
]

function pausedWrite() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    release: release.resolve,
    async write(options: LinkRequestOptions) {
      entered.resolve()
      const { signal } = options
      if (signal === undefined) throw new Error('transfer requests need cancellation')
      const cancelled = Promise.withResolvers<void>()
      const stop = () =>
        cancelled.reject(new SigilError('cancelled', 'write interrupted', { delivery: 'sent' }))
      signal.addEventListener('abort', stop, { once: true })
      try {
        await Promise.race([release.promise, cancelled.promise])
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
  }
}

describe('reciprocal transfer coordinator', () => {
  it('holds direct transfer opens behind the usage gate and rechecks endpoint identity', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const source = sourceOf(small)
    const destination = destinationOf()
    const env = await harness(source, destination, allowed, async (agent, nodeAlias, signal) => {
      expect(agent).toBe(worker)
      expect(['read-node', 'write-node']).toContain(nodeAlias)
      expect(signal.aborted).toBe(false)
      entered.resolve()
      await release.promise
    })
    const completion = env.prepare().run(env.run.signal)
    await entered.promise
    expect(source.methods).toEqual([])
    expect(destination.methods).toEqual([])
    env.catalog.upsert('write-node', 'write-id', {
      name: 'destination',
      path: 'C:\\src',
      registration: 'write-generation-2',
    })
    release.resolve()
    const report = await completion
    expect(report.receipt).toMatchObject({
      status: 'failed',
      failed: { code: 'precondition_failed', reason: 'stale_registration' },
    })
    expect(source.methods).toEqual([])
    expect(destination.methods).toEqual([])
  })

  it('rejects either missing grant or capability before sending either endpoint anything', async () => {
    for (const workspace of ['source', 'destination']) {
      const source = sourceOf(small)
      const destination = destinationOf()
      // oxlint-disable-next-line no-await-in-loop -- each workspace policy builds its own serial harness
      const env = await harness(source, destination, {
        permissions: { allow: [{ kind: 'workspace', workspace }], deny: [] },
      })
      expect(() => env.prepare()).toThrow(expect.objectContaining({ code: 'target_denied' }))
      expect(source.methods).toEqual([])
      expect(destination.methods).toEqual([])
    }
    const source = sourceOf(small)
    const destination = destinationOf()
    destination.refuseCapability()
    const env = await harness(source, destination)
    expect(() => env.prepare()).toThrow(
      expect.objectContaining({ data: { reason: 'transfer_unsupported' } }),
    )
    expect(source.methods).toEqual([])
    expect(destination.methods).toEqual([])
  })

  it('keeps one unacknowledged block in flight and survives a foreground handoff', async () => {
    const body = Buffer.alloc(TRANSFER_CHUNK_BYTES * 2 + 17, 0xff)
    const source = sourceOf([{ path: 'large', body }])
    const paused = pausedWrite()
    const destination = destinationOf(paused)
    const env = await harness(source, destination)
    const prepared = env.prepare()
    const completion = prepared.run(env.run.signal)
    await paused.entered
    env.original.abort()
    expect(source.pulls).toEqual([0])
    expect(destination.committed.size).toBe(0)
    paused.release()
    const report = await completion
    expect(source.pulls).toEqual([0, TRANSFER_CHUNK_BYTES, TRANSFER_CHUNK_BYTES * 2])
    expect(destination.committed.get('large')).toEqual(body)
    expect(report.receipt).toMatchObject({
      status: 'completed',
      files: 1,
      bytes: body.length,
      unprocessed_entries: 0,
    })
  })

  it('stops the destination on loss of the other link rather than waiting for its slow write', async () => {
    const source = sourceOf(small)
    const paused = pausedWrite()
    const destination = destinationOf(paused)
    const env = await harness(source, destination)
    const completion = env.prepare().run(env.run.signal)
    await paused.entered
    source.end.abort()
    const report = await completion
    expect(report.receipt).toMatchObject({
      status: 'failed',
      files: 0,
      failed: { code: 'node_offline' },
      unprocessed_entries: 1,
    })
    expect(destination.aborts).toBe(1)
    expect(destination.committed.size).toBe(0)
  })

  it('expires the active copy without advancing the source past a stalled acknowledgement', async () => {
    const source = sourceOf([{ path: 'large', body: Buffer.alloc(TRANSFER_CHUNK_BYTES * 2) }])
    const paused = pausedWrite()
    const destination = destinationOf(paused)
    const env = await harness(source, destination)
    const completion = env.prepare().run(env.run.signal)
    await paused.entered
    env.run.abort('timeout')
    const report = await completion
    expect(report.receipt).toMatchObject({
      status: 'failed',
      files: 0,
      failed: { code: 'timeout' },
    })
    expect(source.pulls).toEqual([0])
    expect(destination.committed.size).toBe(0)
    expect(destination.aborts).toBe(1)
  })

  it('refuses a replacement link before sending any frame even with the same node id', async () => {
    const source = sourceOf(small)
    const destination = destinationOf()
    const replacement = destinationOf()
    const env = await harness(source, destination)
    const prepared = env.prepare()
    env.links.set('write-id', replacement.link)
    const report = await prepared.run(env.run.signal)
    expect(report.receipt).toMatchObject({ status: 'failed', failed: { code: 'node_offline' } })
    expect(source.methods).toEqual([])
    expect(destination.methods).toEqual([])
    expect(replacement.methods).toEqual([])
  })

  it('does not publish after permissions or the target root change across sealing', async () => {
    for (const change of ['revoke', 'replace'] as const) {
      const source = sourceOf(small)
      const update = Promise.withResolvers<() => void>()
      const destination = destinationOf({
        write: async () => {
          ;(await update.promise)()
        },
      })
      // oxlint-disable-next-line no-await-in-loop -- each change observes an independent sealed transfer
      const env = await harness(source, destination)
      update.resolve(
        change === 'revoke'
          ? () => {
              void env.access.remove(worker)
            }
          : () => {
              env.catalog.upsert('write-node', 'write-id', {
                name: 'destination',
                path: 'C:\\replacement',
                registration: 'new',
              })
            },
      )
      // oxlint-disable-next-line no-await-in-loop -- only one endpoint mutation is exercised per iteration
      const report = await env.prepare().run(env.run.signal)
      expect(report.receipt).toMatchObject({
        status: 'failed',
        files: 0,
        failed: { code: change === 'revoke' ? 'target_denied' : 'precondition_failed' },
      })
      expect(destination.committed.size).toBe(0)
      expect(destination.aborts).toBe(1)
    }
  })

  it('differentiates a known conflict from an unknown publication without replay', async () => {
    for (const loss of [false, true]) {
      const source = sourceOf(small)
      const destination = destinationOf({
        onEntry(path) {
          if (!loss && path === 'second') {
            throw new SigilError('precondition_failed', 'destination exists', {
              delivery: 'answered',
              data: { reason: REASON_ALREADY_EXISTS },
            })
          }
        },
        afterPublish(path) {
          if (loss && path === 'second')
            throw new SigilError('node_offline', 'lost acknowledgement', { delivery: 'sent' })
        },
      })
      // oxlint-disable-next-line no-await-in-loop -- each publication outcome runs its own serial transfer
      const env = await harness(source, destination)
      // oxlint-disable-next-line no-await-in-loop -- the transfer finishes before the next loss outcome is built
      const report = await env.prepare().run(env.run.signal)
      expect(report.receipt).toMatchObject({
        status: loss ? 'unknown' : 'partial',
        files: 1,
        bytes: 3,
        conflicts: loss ? 0 : 1,
      })
      if (loss) {
        expect(report.receipt.unknown).toMatchObject({ path: 'second', code: 'node_offline' })
        expect(report.receipt.reconcile).toContain('Inspect the destination')
      }
      expect(destination.committed.get('first')).toEqual(small[0].body)
      expect(destination.committed.has('second')).toBe(loss)
      expect(destination.aborts).toBe(1)
    }
  })
})
