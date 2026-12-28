import {
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
  SigilError,
} from 'sigil'
import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { isRecord } from '#arcanist/domain/json'
import { createResourceCatalog } from '#arcanist/resources/catalog'
import { resourceAddress } from '#arcanist/resources/paths'
import { createScopedResourceOperations } from '#arcanist/resources/scoped'
import { writeResourceDefinition } from '#arcanist/resources/write'

import { rpcFixture } from '../support/rpc.js'

import type { ResolvedTarget, WorkspaceLocation } from '#arcanist/domain/target'
import type { ResourceEntry, ResourceSelection } from '#arcanist/resources/types'

const nodeId = 'dev-identity'
const agentId = 'resource-agent'
const wsPath = '.agents/skills/review/SKILL.md'
const onlyUsePath = `/work/project/${wsPath}`
const body = '---\ndescription: Review project\n---\nexact raw body\n'

function selection(entry: ResourceEntry): ResourceSelection {
  if (entry.selection === undefined) throw new Error('fixture did not return a selection')
  return entry.selection
}

function fixture(allowTarget?: (target: ResolvedTarget) => boolean) {
  const calls: { method: string; path: unknown; workspace: unknown }[] = []
  const writes: unknown[] = []
  let agentsRoot: string | undefined
  let projectVersion = 'dir-1'
  let disconnectBeforeWrite = false
  let lifecycle: 'open' | 'closing' = 'open'
  let registration = 'ws-registration-1'
  let generation: number | undefined = 1
  let redirectedFile: string | undefined
  let version = 'file-1'
  let huge = false
  let globalReads = 0
  const access = new MemoryAgentAccessStore()
  access.registerRoot(agentId)
  const rpc = rpcFixture((node, method, params, options) => {
    if (!isRecord(params) || node !== 'dev') throw new Error('unrecognized test route')
    if (method === METHOD_FS_WRITE && disconnectBeforeWrite) generation = undefined
    options?.beforeSend?.()
    if (options?.binding?.node_id !== nodeId) throw new Error('request omitted its binding')
    const { path, workspace } = params
    if (
      workspace !== undefined &&
      (workspace !== 'frontend' || options.binding.registration !== registration)
    ) {
      throw new Error('request did not use the real workspace binding')
    }
    calls.push({ method, path, workspace })
    switch (method) {
      case METHOD_WORKSPACE_STATUS:
        return { path: '/work/frontend', registration, lifecycle }
      case METHOD_FS_LIST: {
        const children: Readonly<Record<string, { name: string; kind: 'dir' | 'file' | 'link' }>> =
          {
            '.': { name: '.agents', kind: 'dir' },
            '.agents': { name: 'skills', kind: 'dir' },
            '.agents/skills': { name: 'review', kind: 'dir' },
            '.agents/skills/review': {
              name: 'SKILL.md',
              kind: redirectedFile === undefined ? 'file' : 'link',
            },
            '/work/project': {
              name: '.agents',
              kind: redirectedFile === undefined ? 'dir' : 'link',
            },
          }
        const entry = typeof path === 'string' ? children[path] : undefined
        return { path, entries: entry === undefined ? [] : [entry], page: { truncated: false } }
      }
      case METHOD_SEARCH_GLOB:
        return {
          path,
          matches: [{ kind: 'file', path: wsPath }],
          total: 1,
          page: { truncated: false },
          program: { status: 'complete' },
        }
      case METHOD_FS_STAT:
        if (path === '/work/picked')
          return { path: '/work/project', kind: 'directory', version: projectVersion }
        if (path === onlyUsePath || path === wsPath) {
          return {
            path: redirectedFile ?? path,
            kind: 'file',
            version,
            size: huge ? 70 * 1024 : Buffer.byteLength(body),
          }
        }
        throw new SigilError('path_invalid', 'absent path', { data: { reason: 'not_found' } })
      case METHOD_FS_READ:
        return {
          path,
          version,
          text: '---\ndescription: Review project\n---',
          program: { status: 'complete', value: body },
        }
      case METHOD_FS_WRITE: {
        writes.push(params)
        const project = isRecord(params.precondition) && params.precondition['project']
        if (isRecord(project)) {
          if (project['version'] !== projectVersion) throw new Error('stale fixture proof')
          projectVersion = 'dir-after-create'
        }
        return {
          path,
          version: 'written-file',
          after: params['content'],
          ...(isRecord(project) ? { project_version: projectVersion } : {}),
        }
      }
      default:
        throw new Error(`unexpected resource method: ${method}`)
    }
  })
  const global = {
    async list() {
      globalReads++
      return [{ file: 'skills/review/SKILL.md', bytes: 3, updatedAt: 1 }]
    },
    async read() {
      globalReads++
      return { body: 'global content', updatedAt: 1 }
    },
    async write() {
      throw new Error('unexpected global write')
    },
    async delete() {
      throw new Error('unexpected global delete')
    },
  }
  const writerPorts = { rpc, global }
  const operations = createScopedResourceOperations({
    agentId,
    allowTarget,
    core: {
      locateWorkspace(name): WorkspaceLocation {
        if (name === 'frontend' || name === 'backend') {
          return { kind: 'unique', node: 'dev', path: `/work/${name}`, nodeId, registration }
        }
        return { kind: 'unknown' }
      },
    },
    targets: () => ['global', 'node:dev', 'ws:backend', 'ws:frontend'],
    ports: {
      ...writerPorts,
      access,
      registry: {
        async list() {
          return []
        },
        async info(name) {
          return { name, nodeId, online: generation !== undefined, agentsRoot }
        },
        nodeId: () => nodeId,
        onlineGeneration: () => generation,
      },
    },
  })
  return {
    access,
    operations,
    calls,
    writes,
    writer: { ports: writerPorts, operations, agentId },
    catalog: createResourceCatalog(operations),
    globalReads: () => globalReads,
    change: (value: {
      lifecycle?: 'closing'
      registration?: string
      disconnected?: boolean
      disconnectBeforeWrite?: boolean
      agentsRoot?: string
      redirectedFile?: string
      huge?: boolean
      version?: string
    }) => {
      if (value.lifecycle) lifecycle = value.lifecycle
      if (value.registration) registration = value.registration
      if (value.disconnected) generation = undefined
      if (value.disconnectBeforeWrite) disconnectBeforeWrite = true
      if (value.agentsRoot) agentsRoot = value.agentsRoot
      if (value.redirectedFile) redirectedFile = value.redirectedFile
      if (value.huge) huge = value.huge
      if (value.version) version = value.version
    },
  }
}

describe('resource operations on the live scoped boundary', () => {
  it('does not read Node, Global or an unrelated workspace for a WS-only caller', async () => {
    const { access, catalog, calls, globalReads } = fixture()
    await access.registerManaged(agentId, {
      defaultTarget: { kind: 'workspace', workspace: 'frontend' },
      permissions: { allow: [{ kind: 'workspace', workspace: 'frontend' }] },
    })
    const menu = await catalog.discover({ kind: 'skill' })
    expect(menu.entries.map((entry) => entry.target)).toEqual(['ws:frontend'])
    expect(globalReads()).toBe(0)
    expect(calls.every(({ workspace }) => workspace === 'frontend')).toBe(true)
    await expect(
      catalog.invoke('/skill node:dev --from /work/picked review'),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(calls.some(({ path }) => path === '/work/picked')).toBe(false)
  })

  it('intersects a Shell channel window even for an otherwise unrestricted Agent', async () => {
    const env = fixture((target) => target.kind === 'workspace' && target.workspace === 'frontend')
    const menu = await env.catalog.discover({ kind: 'skill' })
    expect(menu.entries.map(({ target }) => target)).toEqual(['ws:frontend'])
    await expect(env.catalog.source({ target: 'ws:backend' })).rejects.toMatchObject({
      code: 'target_denied',
    })
    expect(env.calls.every(({ workspace }) => workspace === 'frontend')).toBe(true)
    expect(env.globalReads()).toBe(0)
  })

  it('rejects an edited file version before fetching the replacement body', async () => {
    const env = fixture()
    const picked = selection(
      await env.catalog.resolve({
        target: 'node:dev',
        from: '/work/picked',
        kind: 'skill',
        name: 'review',
      }),
    )
    env.calls.length = 0
    env.change({ version: 'file-2' })
    await expect(env.catalog.load(picked)).rejects.toMatchObject({
      data: { reason: 'resource_selection_stale' },
    })
    expect(env.calls.some(({ method }) => method === METHOD_FS_READ)).toBe(false)
  })

  it('selects a never-registered directory through a node without starting workspace work', async () => {
    const { catalog, calls } = fixture()
    await expect(
      catalog.invoke('/skill node:dev --from /work/picked review'),
    ).resolves.toMatchObject({
      body,
      provenance: { target: 'node:dev', root: '/work/project', path: wsPath },
    })
    expect(
      calls.some(({ method, path }) => method === METHOD_FS_READ && path === onlyUsePath),
    ).toBe(true)
    expect(calls.every(({ workspace }) => workspace === undefined)).toBe(true)
  })

  it.each([
    { lifecycle: 'closing' as const },
    { registration: 'reopened' },
    { disconnected: true },
  ])('refuses a saved choice if the bound workspace changes: %j', async (change) => {
    const env = fixture()
    const picked = selection(
      await env.catalog.resolve({ target: 'ws:frontend', kind: 'skill', name: 'review' }),
    )
    env.calls.length = 0
    env.change(change)
    await expect(env.catalog.load(picked)).rejects.toMatchObject({
      data: { reason: 'resource_selection_stale' },
    })
    expect(env.calls.some(({ method }) => method === METHOD_FS_READ)).toBe(false)
  })

  it('refuses linked paths before obtaining body text or checking an existing write address', async () => {
    const env = fixture()
    env.change({ redirectedFile: '/outside/SKILL.md' })
    const directory = await env.catalog.source({ target: 'node:dev', from: '/work/picked' })
    const address = resourceAddress(directory, 'skill', 'new')
    await expect(env.operations.checkResourcePath(directory, address.path)).rejects.toMatchObject({
      data: { reason: 'resource_path_outside_source' },
    })
    await expect(env.catalog.invoke('/skill ws:frontend review')).rejects.toMatchObject({
      code: 'path_invalid',
    })
    await expect(
      env.catalog.invoke('/skill node:dev --from /work/picked review'),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(env.calls.some(({ method }) => method === METHOD_FS_READ)).toBe(false)
  })

  it.each([
    ['node:dev', '/home/dev/.agents/commands/new.md', undefined],
    ['ws:frontend', '.agents/commands/new.md', 'frontend'],
  ])(
    'creates in an empty %s hierarchy through its bound node write',
    async (target, path, workspace) => {
      const env = fixture()
      env.change({ agentsRoot: '/home/dev/.agents' })
      const source = await env.catalog.source({ target })
      const address = resourceAddress(source, 'command', 'new')
      const result = await writeResourceDefinition(
        env.writer,
        address,
        'requested text',
        null,
        new AbortController().signal,
      )
      expect(result).toMatchObject({
        selection: { path, version: 'written-file' },
        text: 'requested text',
      })
      expect(env.writes).toEqual([
        {
          ...(workspace === undefined ? {} : { workspace }),
          path,
          content: 'requested text',
          precondition: { kind: 'resource_absent' },
        },
      ])
      expect(env.calls.some(({ method }) => method === METHOD_FS_LIST)).toBe(false)
    },
  )

  it('retains the refreshed directory selection after creating its first definition', async () => {
    const env = fixture()
    const source = await env.catalog.source({ target: 'node:dev', from: '/work/picked' })
    const address = resourceAddress(source, 'command', 'new')
    const result = await writeResourceDefinition(
      env.writer,
      address,
      'body',
      null,
      new AbortController().signal,
    )
    await env.operations.check(result.selection.source)
    expect(result.selection.source).toMatchObject({ rootVersion: 'dir-after-create' })
  })

  it('sends an editor update as an explicit revision and rejects a stale generation before sending', async () => {
    const env = fixture()
    const source = await env.catalog.source({ target: 'ws:frontend' })
    const address = resourceAddress(source, 'skill', 'review')
    const signal = new AbortController().signal
    await writeResourceDefinition(env.writer, address, 'replace', 'file-1', signal)
    expect(env.writes).toMatchObject([
      { path: wsPath, precondition: { kind: 'explicit_version', version: 'file-1' } },
    ])
    env.change({ disconnectBeforeWrite: true })
    await expect(
      writeResourceDefinition(env.writer, address, 'not sent', 'file-1', signal),
    ).rejects.toMatchObject({ data: { reason: 'resource_selection_stale' } })
    expect(env.writes).toHaveLength(1)
  })

  it('refuses a body above the read budget without requesting it, and distinguishes offline from no advertised root', async () => {
    const env = fixture()
    env.change({ huge: true })
    await expect(
      env.catalog.invoke('/skill node:dev --from /work/picked review'),
    ).rejects.toMatchObject({
      code: 'result_too_large',
      data: { reason: 'resource_body_too_large' },
    })
    expect(env.calls.some(({ method }) => method === METHOD_FS_READ)).toBe(false)
    await expect(env.catalog.discover({ target: 'node:dev' })).resolves.toMatchObject({
      entries: [],
      incomplete: false,
    })
    env.change({ disconnected: true })
    await expect(env.catalog.discover({ target: 'node:dev' })).resolves.toMatchObject({
      entries: [],
      unavailable: [{ target: 'node:dev', code: 'node_offline' }],
      incomplete: true,
    })
  })
})
