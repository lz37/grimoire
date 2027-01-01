import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import { CoreError, createArcanist, MemoryAgentAccessStore } from 'arcanist'
import { METHOD_FS_LIST, METHOD_FS_STAT, SigilError } from 'sigil'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bookmark,
  checkReference,
  listDirectory,
  nodeDirectory,
  refreshDirectory,
  resolveWorkspaceBinding,
  treeRoots,
  validateDirectory,
  workspaceDirectory,
} from '#dsh-grimoire/web/tree'

import { unusedWait } from '../host/wait-fixture.js'

import type { GlobalEntry, NodeInfo, NodeRegistryPort, RpcPort, RuntimePorts } from 'arcanist'
import type { FsListEntry, FsListResult, FsStatResult, RequestBinding } from 'sigil'

import type { WebDirectory, WebDirectoryEntry } from '#dsh-grimoire/web/contract'
import type { WebSession } from '#dsh-grimoire/web/session'

interface FakeNode {
  name: string
  nodeId: string
  online: boolean
  generation: number
}

interface FakeWorkspace {
  node: string
  nodeId: string
  path: string
  registration: string
}

interface FakeEntry {
  kind: 'file' | 'directory' | 'link'
  version: string
}

class FakeFs {
  readonly entries = new Map<string, FakeEntry>()

  order = 1

  constructor() {
    this.dir('/')
    this.dir('/proj')
  }

  dir(path: string): void {
    if (path === '/') {
      this.entries.set('/', { kind: 'directory', version: `v${this.order++}` })
      return
    }
    this.entries.set(path, { kind: 'directory', version: `v${this.order++}` })
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (!this.entries.has(parent)) this.dir(parent)
  }

  file(path: string): void {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (!this.entries.has(parent)) this.dir(parent)
    this.entries.set(path, { kind: 'file', version: `v${this.order++}` })
  }

  link(path: string): void {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (!this.entries.has(parent)) this.dir(parent)
    this.entries.set(path, { kind: 'link', version: `v${this.order++}` })
  }

  remove(path: string): void {
    for (const key of this.entries.keys()) {
      if (key === path || key.startsWith(`${path}/`)) this.entries.delete(key)
    }
  }

  children(path: string): Array<{ name: string; kind: FakeEntry['kind']; version: string }> {
    const prefix = path === '/' ? '/' : `${path}/`
    const rows: Array<{ name: string; kind: FakeEntry['kind']; version: string }> = []
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix) || key === path) continue
      const rest = key.slice(prefix.length)
      if (rest.length === 0 || rest.includes('/')) continue
      rows.push({ name: rest, kind: entry.kind, version: entry.version })
    }
    return rows.toSorted((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )
  }
}

function unused(): never {
  throw new Error('unexpected web directory fixture operation')
}

function makeWorld() {
  const fs = new FakeFs()
  const nodes = new Map<string, FakeNode>()
  const workspaces = new Map<string, FakeWorkspace>()
  const calls: Array<{
    readonly node: string
    readonly method: string
    readonly params: unknown
    readonly binding?: RequestBinding
  }> = []

  const node = (name: string, nodeId: string, online = true, generation = 1): FakeNode => {
    const row = { name, nodeId, online, generation }
    nodes.set(name, row)
    return row
  }

  const registry: NodeRegistryPort = {
    async list(): Promise<readonly NodeInfo[]> {
      return [...nodes.values()].map((row) => ({
        name: row.name,
        online: row.online,
        nodeId: row.nodeId,
      }))
    },
    async info(name) {
      const row = nodes.get(name)
      return row === undefined
        ? undefined
        : { name: row.name, online: row.online, nodeId: row.nodeId }
    },
    nodeId(name) {
      return nodes.get(name)?.nodeId
    },
    onlineGeneration(nodeId) {
      for (const row of nodes.values()) {
        if (row.nodeId === nodeId && row.online) return row.generation
      }
      return undefined
    },
  }

  function locateWorkspace(name: string, expectedNodeId?: string) {
    const row = workspaces.get(name)
    if (row === undefined) return { kind: 'unknown' as const }
    if (expectedNodeId !== undefined && row.nodeId !== expectedNodeId) {
      return { kind: 'unknown' as const }
    }
    return {
      kind: 'unique' as const,
      node: row.node,
      path: row.path,
      nodeId: row.nodeId,
      registration: row.registration,
    }
  }

  const absolute = (params: Record<string, unknown>): string => {
    const raw = typeof params['path'] === 'string' ? params['path'] : ''
    const workspace = typeof params['workspace'] === 'string' ? params['workspace'] : undefined
    if (workspace === undefined) return raw
    const root = workspaces.get(workspace)?.path
    if (root === undefined) throw new SigilError('precondition_failed', 'stale workspace')
    if (raw === '.' || raw === '') return root
    return root === '/' ? `/${raw}` : `${root}/${raw}`
  }

  const rpc: RpcPort = {
    async request<Result>(
      _node: string,
      method: string,
      params: unknown,
      options?: { readonly binding?: RequestBinding },
    ): Promise<Result> {
      const record = hasPlainPrototype(params) && !Array.isArray(params) ? params : {}
      calls.push({
        node: _node,
        method,
        params,
        ...(options?.binding === undefined ? {} : { binding: options.binding }),
      })
      const meta = nodes.get(_node)
      if (meta === undefined) throw new SigilError('node_unknown', 'unknown node')
      const boundNode = options?.binding?.node_id
      if (boundNode !== undefined && boundNode !== meta.nodeId) {
        throw new SigilError('precondition_failed', 'node changed', {
          data: { reason: 'stale_node' },
        })
      }
      if (!meta.online) throw new SigilError('node_offline', 'node offline')
      let reply: FsStatResult | FsListResult
      if (method === METHOD_FS_STAT) {
        const resolved = absolute(record)
        const entry = fs.entries.get(resolved)
        if (entry === undefined) {
          throw new SigilError('path_invalid', `no such path: ${resolved}`, {
            data: { reason: 'not_found', path: resolved },
          })
        }
        const rawPath = record['path']
        const shown =
          typeof record['workspace'] === 'string'
            ? typeof rawPath === 'string'
              ? rawPath
              : '.'
            : resolved
        reply = {
          path: shown,
          kind: entry.kind === 'link' ? 'other' : entry.kind,
          size: 0,
          version: entry.version,
        }
      } else if (method === METHOD_FS_LIST) {
        const requested = absolute(record)
        const entry = fs.entries.get(requested)
        if (entry === undefined) {
          throw new SigilError('path_invalid', `no such path: ${requested}`, {
            data: { reason: 'not_found', path: requested },
          })
        }
        if (entry.kind !== 'directory') {
          throw new SigilError('path_invalid', `not a directory: ${requested}`, {
            data: { reason: 'not_a_directory', path: requested },
          })
        }
        const selector = Array.isArray(record['selector']) ? record['selector'] : []
        const range = typeof selector[0] === 'string' ? /^(\d+)-(\d+)$/u.exec(selector[0]) : null
        const all = fs.children(requested)
        const start = range === null ? 0 : Math.max(0, Number(range[1]) - 3)
        const end = range === null ? all.length : Math.min(all.length, Number(range[2]) - 2)
        const page = all.slice(start, end)
        reply = {
          path:
            typeof record['workspace'] === 'string'
              ? typeof record['path'] === 'string'
                ? record['path']
                : '.'
              : requested,
          total: all.length,
          entries: page.map((row): FsListEntry =>
            row.kind === 'file'
              ? { name: row.name, kind: 'file', size: 1 }
              : { name: row.name, kind: row.kind === 'directory' ? 'dir' : row.kind },
          ),
          page: { text: '', first_line: 1, last_line: 1, total_lines: 0, truncated: false },
        }
      } else {
        throw new Error(`unexpected method ${method}`)
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the RPC caller selects the wire result for the method handled above
      return reply as Result
    },
  }

  let globalRows: GlobalEntry[] = []

  const global = {
    async list(): Promise<readonly GlobalEntry[]> {
      return globalRows
    },
    async read() {
      return { body: '', updatedAt: 0 }
    },
    async write() {
      return { updatedAt: 0 }
    },
    async delete() {},
  }

  const ports: RuntimePorts = {
    registry,
    rpc,
    global,
    access: new MemoryAgentAccessStore(),
    image: { read: async () => unused() },
    wait: unusedWait,
    clock: { now: () => 0 },
    metrics: { observe() {} },
  }
  const core = Object.assign(createArcanist(ports), { locateWorkspace })

  const session = () => {
    let live = true
    const changed = vi.fn()
    const value: WebSession = {
      get agent() {
        return unused()
      },
      agentId: 'owner',
      core,
      ports,
      get hub() {
        return unused()
      },
      state: {},
      signal: new AbortController().signal,
      current() {
        if (!live) throw new CoreError('target_denied', 'session ended')
      },
      changed,
      notify() {},
      get operations() {
        return unused()
      },
      get catalog() {
        return unused()
      },
      async targets() {
        return []
      },
    }
    return {
      session: value,
      changed,
      dispose: () => {
        live = false
      },
    }
  }

  return {
    fs,
    nodes,
    workspaces,
    calls,
    node,
    registry,
    session,
    setGlobal(rows: GlobalEntry[]) {
      globalRows = rows
    },
    globalRows: () => globalRows,
  }
}

const homes: string[] = []

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'grimoire-web-test-'))
  homes.push(home)
  process.env.DSH_HOME = home
})

afterEach(async () => {
  delete process.env.DSH_HOME
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

function asDirectory(entry: WebDirectoryEntry): WebDirectory {
  if (entry.type !== 'directory') throw new Error(`expected a directory, got ${entry.name}`)
  return {
    target: entry.target,
    path: entry.path,
    binding: entry.binding,
    type: 'directory',
  }
}

function reasonOf(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const reason: unknown = Reflect.get(data, 'reason')
  return typeof reason === 'string' ? reason : undefined
}

async function staleError(run: Promise<unknown>): Promise<CoreError> {
  try {
    await run
  } catch (error) {
    if (!(error instanceof CoreError)) throw error
    expect(error.code).toBe('precondition_failed')
    expect(reasonOf(error.data)).toBe('stale_binding')
    return error
  }
  throw new Error('expected a stale binding failure')
}

describe('web directory tree', () => {
  it('projects stable roots and lists bounded global virtual directories', async () => {
    const world = makeWorld()
    world.node('n1', 'id1', true, 1)
    world.setGlobal([
      { file: 'AGENTS.md', bytes: 2, updatedAt: 10 },
      { file: 'commands/review.md', bytes: 2, updatedAt: 11 },
      { file: 'skills/review/SKILL.md', bytes: 2, updatedAt: 12 },
      { file: 'skills/review/refs/guide.md', bytes: 2, updatedAt: 13 },
    ])
    const a = world.session()
    const roots = await treeRoots(a.session, { workspaces: [] })
    expect(roots.global).toMatchObject({ target: 'global', path: '.', type: 'directory' })
    const directory: unknown = expect.objectContaining({
      target: 'node:n1',
      path: '/',
      type: 'directory',
    })
    expect(roots.nodes).toEqual([
      expect.objectContaining({
        target: 'node:n1',
        name: 'n1',
        online: true,
        directory,
      }),
    ])
    const again = await treeRoots(a.session, { workspaces: [] })
    expect(again.global.binding).toBe(roots.global.binding)
    expect(again.nodes[0]?.directory?.binding).toBe(roots.nodes[0]?.directory?.binding)

    const root = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: roots.global,
    })
    expect(root.entries.map((entry) => [entry.name, entry.type, entry.path])).toEqual([
      ['AGENTS.md', 'file', 'AGENTS.md'],
      ['commands', 'directory', 'commands'],
      ['skills', 'directory', 'skills'],
    ])
    const commands = asDirectory(root.entries.find((entry) => entry.name === 'commands')!)
    const commandsPage = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: commands,
    })
    expect(commandsPage.entries).toEqual([
      expect.objectContaining({
        name: 'review.md',
        target: 'global',
        path: 'commands/review.md',
        type: 'file',
      }),
    ])
    const skills = asDirectory(root.entries.find((entry) => entry.name === 'skills')!)
    const skillsPage = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: skills,
    })
    expect(skillsPage.entries).toEqual([
      expect.objectContaining({
        name: 'review',
        target: 'global',
        path: 'skills/review',
        type: 'directory',
      }),
    ])
    const review = asDirectory(skillsPage.entries[0])
    const reviewPage = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: review,
    })
    expect(reviewPage.entries.map((entry) => entry.name)).toEqual(['SKILL.md', 'refs'])
    const refs = asDirectory(reviewPage.entries.find((entry) => entry.name === 'refs')!)
    await checkReference(a.session, refs)
    const favoritedRefs = await bookmark(a.session, {
      sessionId: 's',
      op: 'bookmark',
      action: 'favorite',
      directory: refs,
    })
    expect(favoritedRefs.directory).toMatchObject({
      target: 'global',
      path: 'skills/review/refs',
      type: 'directory',
    })

    const command = commandsPage.entries[0]
    await checkReference(a.session, command)
    const oldRows = world.globalRows()
    world.setGlobal(
      oldRows.map((row) => (row.file === 'commands/review.md' ? { ...row, updatedAt: 99 } : row)),
    )
    await staleError(checkReference(a.session, command))
    const refreshed = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: commands,
    })
    expect(refreshed.entries[0]?.binding).not.toBe(command.binding)
    await checkReference(a.session, refreshed.entries[0])

    const skill = asDirectory(skillsPage.entries[0])
    await checkReference(a.session, skill)
    world.setGlobal(oldRows.filter((row) => !row.file.startsWith('skills/review/')))
    await staleError(checkReference(a.session, skill))
    await staleError(
      listDirectory(a.session, { sessionId: 's', op: 'listDirectory', directory: skill }),
    )
  })

  it('lists node and workspace directories with real bounds, authority bindings and cursor checks', async () => {
    const world = makeWorld()
    world.node('n1', 'id1', true, 1)
    world.fs.dir('/a')
    world.fs.file('/a/inside.txt')
    world.fs.file('/b.txt')
    world.fs.link('/link')
    world.fs.dir('/proj/src')
    world.fs.file('/proj/src/main.ts')
    for (let index = 0; index < 205; index++) {
      world.fs.file(`/big/f${String(index).padStart(3, '0')}.txt`)
    }
    world.workspaces.set('proj', { node: 'n1', nodeId: 'id1', path: '/proj', registration: 'reg1' })
    const a = world.session()
    const roots = await treeRoots(a.session, { workspaces: [] })
    const nodeRoot = roots.nodes[0].directory!
    const rootPage = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: nodeRoot,
    })
    expect(rootPage.entries.map((entry) => [entry.name, entry.type, entry.path])).toEqual([
      ['a', 'directory', '/a'],
      ['b.txt', 'file', '/b.txt'],
      ['big', 'directory', '/big'],
      ['proj', 'directory', '/proj'],
    ])
    const listCall = world.calls.find((call) => call.method === METHOD_FS_LIST)!
    expect(listCall.binding).toEqual({ node_id: 'id1' })
    expect(listCall.params).toMatchObject({ path: '/', selector: ['3-202', 'raw'] })

    const big = asDirectory(rootPage.entries.find((entry) => entry.name === 'big')!)
    const first = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: big,
    })
    expect(first.entries).toHaveLength(200)
    expect(first.next).toBeTypeOf('string')
    const second = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: big,
      cursor: first.next!,
    })
    expect(second.entries).toHaveLength(5)
    expect(second.next).toBeUndefined()
    const aEntry = asDirectory(rootPage.entries.find((entry) => entry.name === 'a')!)
    await staleError(
      listDirectory(a.session, {
        sessionId: 's',
        op: 'listDirectory',
        directory: aEntry,
        cursor: first.next!,
      }),
    )

    const workspace = workspaceDirectory(a.session, {
      alias: 'proj',
      node: 'n1',
      root: '/proj',
      registration: 'reg1',
      nodeId: 'id1',
    })
    const wsRoot = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: workspace,
    })
    expect(wsRoot.entries).toEqual([
      expect.objectContaining({ name: 'src', target: 'ws:proj', path: 'src', type: 'directory' }),
    ])
    const wsCall = world.calls.findLast((call) => call.method === METHOD_FS_LIST)!
    expect(wsCall.params).toMatchObject({
      path: '.',
      workspace: 'proj',
      selector: ['3-202', 'raw'],
    })
    expect(wsCall.binding).toEqual({ node_id: 'id1', workspace: 'proj', registration: 'reg1' })

    const src = asDirectory(wsRoot.entries[0])
    const childPage = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: src,
    })
    const main = childPage.entries[0]
    expect(main).toMatchObject({ name: 'main.ts', path: 'src/main.ts', type: 'file' })
    await checkReference(a.session, main)
    const wsStat = world.calls.findLast(
      (call) => call.method === METHOD_FS_STAT && call.binding?.workspace === 'proj',
    )
    expect(wsStat?.params).toEqual({ path: 'src/main.ts', workspace: 'proj' })
    await checkReference(a.session, src)
    await checkReference(
      a.session,
      rootPage.entries.find((entry) => entry.name === 'b.txt')!,
    )

    world.workspaces.set('proj', { node: 'n1', nodeId: 'id1', path: '/proj', registration: 'reg2' })
    await staleError(checkReference(a.session, main))
    await staleError(
      listDirectory(a.session, { sessionId: 's', op: 'listDirectory', directory: workspace }),
    )

    const b = rootPage.entries.find((entry) => entry.name === 'b.txt')!
    world.nodes.set('n1', { name: 'n1', nodeId: 'id2', online: true, generation: 3 })
    await staleError(checkReference(a.session, b))

    const world2 = makeWorld()
    world2.node('n1', 'id1', true, 1)
    world2.workspaces.set('proj', {
      node: 'n1',
      nodeId: 'id1',
      path: '/proj',
      registration: 'reg1',
    })
    world2.fs.dir('/a')
    world2.fs.file('/a/one.txt')
    const s2 = world2.session()
    const s2Root = (await treeRoots(s2.session, { workspaces: [] })).nodes[0].directory!
    const s2Page = await listDirectory(s2.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: s2Root,
    })
    const one = s2Page.entries.find((entry) => entry.name === 'a')!
    await staleError(
      listDirectory(a.session, {
        sessionId: 's',
        op: 'listDirectory',
        directory: asDirectory(one),
      }),
    )
  })

  it('keeps durable private owner bookmarks across sessions and revalidates their source', async () => {
    const world = makeWorld()
    world.node('n1', 'id1', true, 1)
    world.fs.dir('/a')
    world.fs.dir('/b')
    world.fs.file('/a/file.txt')
    for (let index = 0; index < 25; index++) world.fs.dir(`/visit${index}`)
    const a = world.session()
    const roots = await treeRoots(a.session, { workspaces: [] })
    const page = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: roots.nodes[0].directory!,
    })
    const aDir = asDirectory(page.entries.find((entry) => entry.name === 'a')!)
    const bDir = asDirectory(page.entries.find((entry) => entry.name === 'b')!)
    const favorited = await bookmark(a.session, {
      sessionId: 's',
      op: 'bookmark',
      action: 'favorite',
      directory: aDir,
    })
    expect(favorited.directory).toMatchObject({ target: 'node:n1', path: '/a', type: 'directory' })
    const visited = await bookmark(a.session, {
      sessionId: 's',
      op: 'bookmark',
      action: 'visit',
      directory: bDir,
    })
    expect(visited.directory).toMatchObject({ path: '/b' })
    expect(a.changed).toHaveBeenCalled()
    for (let index = 0; index < 25; index++) {
      const directory = nodeDirectory(a.session, 'n1', `/visit${index}`)
      // oxlint-disable-next-line no-await-in-loop -- each persisted visit must precede the next in recent order
      await bookmark(a.session, {
        sessionId: 's',
        op: 'bookmark',
        action: 'visit',
        directory,
      })
    }

    const home = process.env.DSH_HOME!
    const file = join(home, 'grimoire', 'web-bookmarks.json')
    const mode = (await stat(file)).mode & 0o777
    expect(mode).toBe(0o600)
    const saved: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!hasPlainPrototype(saved) || Array.isArray(saved)) {
      throw new Error('expected a bookmark file object')
    }
    expect(saved.version).toBe(1)
    expect(saved.favorites).toHaveLength(1)
    expect(saved.recent).toHaveLength(20)
    expect(JSON.stringify(saved)).not.toContain(aDir.binding)

    const b = world.session()
    const next = await treeRoots(b.session, { workspaces: [] })
    expect(next.favorites).toHaveLength(1)
    expect(next.favorites[0]?.directory).toMatchObject({ target: 'node:n1', path: '/a' })
    expect(next.recent[0]?.directory).toMatchObject({ path: '/visit24' })
    expect(next.recent).toHaveLength(20)
    await checkReference(b.session, next.favorites[0].directory)
    await staleError(
      listDirectory(a.session, {
        sessionId: 's',
        op: 'listDirectory',
        directory: next.favorites[0].directory,
      }),
    )

    world.fs.remove('/a')
    await staleError(checkReference(b.session, next.favorites[0].directory))
    const removed = await bookmark(b.session, {
      sessionId: 's',
      op: 'bookmark',
      action: 'unfavorite',
      directory: next.favorites[0].directory,
    })
    expect(removed).toEqual({})
    const after = await treeRoots(b.session, { workspaces: [] })
    expect(after.favorites).toHaveLength(0)

    world.nodes.set('n1', { name: 'n1', nodeId: 'id2', online: true, generation: 2 })
    await staleError(checkReference(b.session, next.recent[0].directory))
    const staleRemoved = await bookmark(b.session, {
      sessionId: 's',
      op: 'bookmark',
      action: 'unfavorite',
      directory: next.recent[0].directory,
    })
    expect(staleRemoved).toEqual({})
  })

  it('validates directories for open and resolves only workspace root bindings', async () => {
    const world = makeWorld()
    world.node('n1', 'id1', true, 4)
    world.fs.file('/a/inside.txt')
    world.fs.file('/proj/src/main.ts')
    world.workspaces.set('proj', { node: 'n1', nodeId: 'id1', path: '/proj', registration: 'reg1' })
    const a = world.session()
    const roots = await treeRoots(a.session, { workspaces: [] })
    const page = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: roots.nodes[0].directory!,
    })
    const aDir = asDirectory(page.entries.find((entry) => entry.name === 'a')!)
    const bound = await validateDirectory(a.session, aDir)
    expect(bound).toMatchObject({
      target: 'node:n1',
      node: 'n1',
      nodeId: 'id1',
      generation: 4,
      path: '/a',
    })
    expect(
      world.calls.some((call) => call.method === METHOD_FS_STAT && call.binding?.node_id === 'id1'),
    ).toBe(true)

    const workspace = workspaceDirectory(a.session, {
      alias: 'proj',
      node: 'n1',
      root: '/proj',
      registration: 'reg1',
      nodeId: 'id1',
    })
    expect(resolveWorkspaceBinding(a.session, workspace.binding)).toMatchObject({
      target: 'ws:proj',
      node: 'n1',
      nodeId: 'id1',
      workspace: 'proj',
      registration: 'reg1',
      path: '/proj',
      generation: 4,
    })
    const wsRoot = await listDirectory(a.session, {
      sessionId: 's',
      op: 'listDirectory',
      directory: workspace,
    })
    const src = asDirectory(wsRoot.entries[0])
    expect(resolveWorkspaceBinding(a.session, src.binding)).toBeUndefined()
    const wsBound = await validateDirectory(a.session, src)
    expect(wsBound).toMatchObject({
      target: 'ws:proj',
      node: 'n1',
      nodeId: 'id1',
      generation: 4,
      workspace: 'proj',
      registration: 'reg1',
      path: '/proj/src',
    })
    const wsDirectoryStat = world.calls.findLast((call) => call.method === METHOD_FS_STAT)
    expect(wsDirectoryStat?.params).toEqual({ path: 'src', workspace: 'proj' })
    expect(wsDirectoryStat?.binding).toEqual({
      node_id: 'id1',
      workspace: 'proj',
      registration: 'reg1',
    })

    const missing = nodeDirectory(a.session, 'n1', '/missing')
    await staleError(validateDirectory(a.session, missing))
    await expect(validateDirectory(a.session, roots.global)).rejects.toMatchObject({
      code: 'target_invalid',
    })
    const refreshed = await refreshDirectory(a.session, src)
    expect(refreshed).toBe(src)

    world.nodes.set('n1', { name: 'n1', nodeId: 'id1', online: false, generation: 4 })
    await staleError(
      listDirectory(a.session, { sessionId: 's', op: 'listDirectory', directory: workspace }),
    )
    const offline = workspaceDirectory(a.session, {
      alias: 'proj',
      node: 'n1',
      root: '/proj',
      registration: 'reg1',
      nodeId: 'id1',
    })
    expect(resolveWorkspaceBinding(a.session, offline.binding)).toMatchObject({
      path: '/proj',
      workspace: 'proj',
    })
    await expect(
      listDirectory(a.session, { sessionId: 's', op: 'listDirectory', directory: offline }),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })
})
