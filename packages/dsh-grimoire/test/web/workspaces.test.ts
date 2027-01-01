import { createArcanist, MemoryAgentAccessStore } from 'arcanist'
import {
  METHOD_FS_STAT,
  METHOD_MCP_START,
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_STATUS,
  SigilError,
  SigilHub,
} from 'sigil'
import { afterEach, describe, expect, it } from 'vitest'

import { WorkspaceNotices } from '#dsh-grimoire/web/changes'
import { ownerSession } from '#dsh-grimoire/web/session'
import { nodeDirectory } from '#dsh-grimoire/web/tree'
import {
  closeWorkspace,
  openWorkspace,
  setDefault,
  workspaceListing,
  workspaceStatus,
} from '#dsh-grimoire/web/workspaces'

import { unusedWait } from '../host/wait-fixture.js'
import { asHostAgent } from '../support/plugin.js'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { NodeInfo, RpcPort, RuntimePorts } from 'arcanist'
import type { FsStatResult, NodeIdentity, NodeMeta, ReadPage, WorkspaceInfo } from 'sigil'

import type { WorkspaceChange } from '#dsh-grimoire/web/session'

const NODE: NodeIdentity = {
  node_id: 'node-a',
  name: 'alpha',
  os: 'linux',
  arch: 'x86_64',
  machine: '',
  description: '',
  capabilities: ['fs'],
  shells: {},
}
const NOW = new Date(0)
const ROOT = '/srv/canonical'
const hubs: SigilHub[] = []

afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()))
})

async function unexpected(): Promise<never> {
  throw new Error('unexpected workspace fixture operation')
}

function project({ name, node_id: nodeId, status }: NodeMeta): NodeInfo {
  return { name, nodeId, online: status === 'online' }
}

function noticeText(notice: UserMessage | undefined): string {
  const block = notice?.content[0]
  if (notice?.content.length !== 1 || block?.type !== 'text') {
    throw new Error('expected one committed environment notice block')
  }
  return block.text
}

/** Use the real contracts and mirrors with an in-memory receiver, never a listening node. */
function fixture() {
  const hub = new SigilHub({
    trusted: [],
    heartbeat: { pingIntervalMs: 1000, pongTimeoutMs: 1000 },
    now: () => NOW,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  })
  hubs.push(hub)
  const { registry } = hub
  const admission = registry.admit(NODE, NOW)
  if (!admission.ok) throw new Error('fixture node refused')
  const access = new MemoryAgentAccessStore()
  access.registerRoot('root-one')
  access.registerRoot('root-two')
  const holders = new Set<string>()
  const calls: Array<{
    readonly method: string
    readonly agent?: string
    readonly params: unknown
  }> = []
  const behavior: {
    failStatus: boolean
    beforeOpen?: () => Promise<void>
    beforeListReply?: () => Promise<void>
  } = { failStatus: false }
  let registered = false
  let registrationNumber = 1
  const info = (): WorkspaceInfo => ({
    name: 'repo',
    path: ROOT,
    registration: `daemon:${registrationNumber}`,
    lifecycle: 'open',
    holder_count: holders.size,
    status: 'running',
    lsp: [{ server: 'language', status: 'running' }],
    mcp: [],
  })
  async function respond(
    method: string,
    params: unknown,
    options?: Parameters<RpcPort['request']>[3],
  ) {
    const agent = options?.agent ?? 'anonymous'
    if (method === METHOD_WORKSPACE_OPEN) {
      await behavior.beforeOpen?.()
      options?.beforeSend?.()
    }
    calls.push({ method, agent, params })
    switch (method) {
      case METHOD_FS_STAT:
        return {
          path: ROOT,
          kind: 'directory',
          size: 0,
          version: 'private-proof',
        } satisfies FsStatResult
      case METHOD_WORKSPACE_LIST: {
        const reply = {
          workspaces: registered ? [info()] : [],
          ...(params &&
          typeof params === 'object' &&
          'include_held' in params &&
          params.include_held === true
            ? { held: registered && holders.has(agent) ? ['repo'] : [] }
            : {}),
        }
        await behavior.beforeListReply?.()
        return reply
      }
      case METHOD_WORKSPACE_OPEN:
        registered = true
        holders.add(agent)
        return info()
      case METHOD_MCP_START:
        return { workspace: 'repo', servers: [] }
      case METHOD_WORKSPACE_STATUS: {
        if (behavior.failStatus) throw new SigilError('timeout', 'status did not answer')
        if (!registered) throw new SigilError('ws_unknown', 'workspace closed')
        const page: ReadPage = {
          text: 'workspace repo',
          first_line: 1,
          last_line: 1,
          total_lines: 3,
          truncated: false,
        }
        return { ...info(), page }
      }
      case METHOD_WORKSPACE_CLOSE:
        if (holders.size > Number(holders.has(agent))) {
          throw new SigilError('precondition_failed', 'workspace still held', {
            data: { reason: 'ws_in_use' },
          })
        }
        registered = false
        holders.delete(agent)
        return { ...info(), lifecycle: 'closing', status: 'stopped' }
      default:
        return unexpected()
    }
  }
  const rpc: RpcPort = {
    request<Result>(
      _node: string,
      method: string,
      params: unknown,
      options?: Parameters<RpcPort['request']>[3],
    ): Promise<Result> {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the RPC caller selects Result for this fixture's method-specific reply
      return respond(method, params, options) as Promise<Result>
    },
  }
  const ports: RuntimePorts = {
    access,
    rpc,
    registry: {
      nodeId: (node) => registry.findByName(node)?.node_id,
      onlineGeneration: (nodeId) => registry.onlineGeneration(nodeId),
      list: async () => registry.list().map(project),
      async info(node) {
        const meta = registry.findByName(node)
        return meta && project(meta)
      },
    },
    image: { read: unexpected },
    wait: unusedWait,
    global: { list: unexpected, read: unexpected, write: unexpected, delete: unexpected },
    clock: { now: () => 0 },
    metrics: { observe() {} },
    push: { deliver: async () => 'project instructions' },
  }
  const core = createArcanist(ports)
  function root(id: string) {
    const notices: WorkspaceChange[] = []
    const session = ownerSession({
      agent: asHostAgent({ id }),
      core,
      ports,
      hub,
      state: {},
      signal: new AbortController().signal,
      current() {},
      changed() {},
      notify(change) {
        notices.push(change)
      },
    })
    const open = () =>
      openWorkspace(session, nodeDirectory(session, 'alpha', '/srv/picked'), 'repo')
    return { session, notices, open }
  }
  return {
    root,
    registry,
    generation: admission.generation,
    calls,
    behavior,
    restart: () => {
      registry.admit(NODE, NOW)
      registered = false
      registrationNumber++
      holders.clear()
    },
  }
}

describe('authenticated workspace lifecycle', () => {
  it('keeps an acquired lease on status failure without repeating open or changing the default', async () => {
    const { root, calls, behavior } = fixture()
    const owner = root('root-one')
    behavior.failStatus = true

    const opened = await owner.open()

    expect(opened).toMatchObject({ status: 'unknown', workspace: { root: ROOT, lease: 'owned' } })
    expect(JSON.stringify(opened)).not.toContain('private-proof')
    expect(calls.filter(({ method }) => method === METHOD_WORKSPACE_OPEN)).toEqual([
      { method: METHOD_WORKSPACE_OPEN, agent: 'root-one', params: { path: ROOT, name: 'repo' } },
    ])
    expect(owner.notices).toEqual([
      {
        kind: 'opened',
        target: 'ws:repo',
        node: NODE.name,
        nodeId: NODE.node_id,
        generation: owner.session.hub.registry.onlineGeneration(NODE.node_id),
        registration: 'daemon:1',
        details: 'project instructions',
      },
    ])
    const reopenedView = await workspaceListing(root('root-one').session)
    expect(reopenedView.defaultTarget).toBeUndefined()
    expect(reopenedView.workspaces).toMatchObject([{ target: 'ws:repo', lease: 'owned' }])
    expect((await workspaceListing(root('root-two').session)).workspaces).toMatchObject([
      { target: 'ws:repo', lease: 'shared' },
    ])
  })

  it('retains a workspace and both real holders when the node refuses last-holder close', async () => {
    const { root } = fixture()
    const first = root('root-one')
    const second = root('root-two')
    const { workspace } = await first.open()
    await second.open()

    expect(await closeWorkspace(first.session, workspace.directory.binding)).toEqual({
      status: 'retained',
    })
    expect(first.notices.map(({ kind }) => kind)).toEqual(['opened'])
    expect((await workspaceListing(first.session)).workspaces).toMatchObject([
      { lease: 'owned', holderCount: 2 },
    ])
    await expect(
      workspaceStatus(second.session, workspace.directory.binding),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
    })
  })

  it('removes a closed registration and its old root cannot issue more operations', async () => {
    const { root } = fixture()
    const owner = root('root-one')
    const { workspace } = await owner.open()
    const { binding } = workspace.directory

    expect(await closeWorkspace(owner.session, binding)).toEqual({ status: 'closed' })
    expect((await workspaceListing(owner.session)).workspaces).toEqual([])
    await expect(workspaceStatus(owner.session, binding)).rejects.toMatchObject({
      code: 'precondition_failed',
    })
    expect(owner.notices.map(({ kind }) => kind)).toEqual(['opened', 'closed'])
  })

  it('does not transfer a picked root to a replacement connection', async () => {
    const { root, registry, generation } = fixture()
    const owner = root('root-one')
    const { workspace } = await owner.open()
    registry.markOffline(NODE.node_id, generation, NOW)
    expect((await workspaceListing(owner.session)).workspaces).toMatchObject([
      { online: false, status: 'unknown', lease: 'unknown' },
    ])
    registry.admit(NODE, NOW)
    const {
      workspaces: [replacement],
    } = await workspaceListing(owner.session)

    await expect(setDefault(owner.session, workspace.directory.binding)).rejects.toMatchObject({
      code: 'precondition_failed',
    })
    await expect(workspaceStatus(owner.session, replacement.directory.binding)).resolves.toEqual({
      summary: 'running (open; holders: 1)\nLSP language: running',
    })
    await setDefault(owner.session, replacement.directory.binding)
    expect((await workspaceListing(owner.session)).defaultTarget).toBe('ws:repo')
  })

  it('reoffers an uncommitted notice and consumes only changes in the committed batch', async () => {
    const { root } = fixture()
    const owner = root('root-one')
    const { workspace } = await owner.open()
    const notices = new WorkspaceNotices()
    notices.add(owner.notices[0])

    const withdrawn = await notices.stage(owner.session)
    const admitted = await notices.stage(owner.session)
    expect(admitted?.content).toEqual(withdrawn?.content)
    if (!withdrawn || !admitted) throw new Error('pending workspace was not staged')
    notices.acknowledge(withdrawn.id)
    expect((await notices.stage(owner.session))?.content).toEqual(admitted.content)

    const opening = await notices.stage(owner.session)
    if (!opening) throw new Error('pending workspace was discarded')
    await closeWorkspace(owner.session, workspace.directory.binding)
    notices.add(owner.notices[1])
    notices.acknowledge(opening.id)

    const closed = await notices.stage(owner.session)
    expect(noticeText(closed)).toContain('"kind":"closed"')
    if (!closed) throw new Error('committing the open removed a newer close')
    notices.acknowledge(closed.id)
    expect(await notices.stage(owner.session)).toBeUndefined()
  })

  it('refreshes the original node after reconnect before disclosing workspace context', async () => {
    const { root, registry, calls, restart } = fixture()
    const owner = root('root-one')
    await owner.open()
    const notices = new WorkspaceNotices()
    notices.add(owner.notices[0])

    registry.admit(NODE, NOW)
    const survived = await notices.stage(owner.session)
    expect(noticeText(survived)).toContain('project instructions')
    expect(calls.filter(({ method }) => method === METHOD_WORKSPACE_LIST)).toHaveLength(1)

    restart()
    const replaced = await notices.stage(owner.session)
    expect(noticeText(replaced)).toContain('check current workspace status')
    expect(noticeText(replaced)).not.toContain('project instructions')
    expect(calls.filter(({ method }) => method === METHOD_WORKSPACE_OPEN)).toHaveLength(1)
  })

  it('does not trust a registration response from a link replaced during notice admission', async () => {
    const { root, registry, restart, behavior } = fixture()
    const owner = root('root-one')
    await owner.open()
    const notices = new WorkspaceNotices()
    notices.add(owner.notices[0])
    registry.admit(NODE, NOW)
    const arrived = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    behavior.beforeListReply = () => {
      arrived.resolve()
      return resume.promise
    }

    const pending = notices.stage(owner.session)
    await Promise.race([pending, arrived.promise])
    restart()
    resume.resolve()

    const notice = await pending
    expect(noticeText(notice)).toContain('check current workspace status')
    expect(noticeText(notice)).not.toContain('project instructions')
  })

  it('rechecks the picked node after waiting on an earlier release before sending open', async () => {
    const { root, registry, behavior, calls } = fixture()
    const owner = root('root-one')
    const arrived = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    behavior.beforeOpen = () => {
      arrived.resolve()
      return resume.promise
    }
    const opening = owner.open()
    const failure = expect(opening).rejects.toMatchObject({ code: 'precondition_failed' })
    await Promise.race([arrived.promise, opening])
    registry.admit(NODE, NOW)
    resume.resolve()

    await failure
    expect(calls.filter(({ method }) => method === METHOD_WORKSPACE_OPEN)).toEqual([])
    expect((await workspaceListing(owner.session)).workspaces).toEqual([])
  })
})
