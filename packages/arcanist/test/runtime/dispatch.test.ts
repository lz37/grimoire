import {
  FS_WATCH_TTL_MS,
  MAX_PROGRAM_BYTES,
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_MCP_CALL,
  METHOD_MCP_DESCRIBE,
  METHOD_MCP_LIST,
  METHOD_MCP_RESOURCE,
  METHOD_MCP_START,
  METHOD_SHELL_RUN,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_STATUS,
  SigilError,
} from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { ProgramSession, programValue } from '#arcanist/program/session'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { createArcanist } from '#arcanist/runtime/compose'

import type { RequestBinding } from 'sigil'

import type { GlobalStorePort, NodeRegistryPort, RpcPort } from '#arcanist/ports/types'
import type { ProgramBudgetOptions } from '#arcanist/runtime/budget'
import type { Arcanist, RuntimePorts } from '#arcanist/runtime/types'
import type { ProgramData } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

interface WorkspaceRow {
  readonly name: string
  readonly path: string
  readonly registration: string
}

interface RecordedRequest {
  readonly node: string
  readonly method: string
  readonly params: unknown
  readonly agent: string | undefined
  readonly binding: RequestBinding | undefined
}

interface ReadGate {
  readonly entered: Promise<void>
  open(): void
}

interface CallOptions {
  readonly agent?: string
  readonly program?: CallContext['program']
  readonly signal?: AbortSignal
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function makeBudget(overrides: Partial<ProgramBudgetOptions> = {}): ProgramBudget {
  return new ProgramBudget({
    maxCalls: 100,
    maxBytes: 1_000_000,
    perAgent: 4,
    perNode: 4,
    perService: 4,
    ...overrides,
  })
}

type ProgramInput = NonNullable<CallContext['program']>

function programFor(
  budget: ProgramBudget,
  options: { readonly maxBytes?: number; readonly version?: string | null } = {},
): ProgramInput {
  return {
    maxBytes: options.maxBytes ?? 1024,
    budget,
    ...(options.version === undefined ? {} : { version: options.version }),
  }
}

function createHarness(global?: GlobalStorePort) {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('parent')
  access.registerRoot('child')
  const nodeIds = new Map<string, string>([
    ['alpha', 'alpha-id'],
    ['beta', 'beta-id'],
  ])
  const workspaces = new Map<string, WorkspaceRow[]>([
    ['alpha', [{ name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-1' }]],
    ['beta', [{ name: 'other', path: '/roots/beta/other', registration: 'reg-beta-1' }]],
  ])
  const requests: RecordedRequest[] = []
  let readProgram: ProgramData | undefined = { status: 'complete', value: 'hello' }
  let held:
    | {
        readonly path: string
        readonly markEntered: () => void
        readonly released: Promise<void>
      }
    | undefined

  const infoOf = (node: string, row: WorkspaceRow) => ({
    name: row.name,
    path: row.path,
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
    registration: row.registration,
  })

  const findRow = (node: string, name?: string, path?: string): WorkspaceRow | undefined => {
    const rows = workspaces.get(node) ?? []
    if (name !== undefined) return rows.find((row) => row.name === name)
    if (path !== undefined) return rows.find((row) => row.path === path)
    return undefined
  }

  const resolvedPathOf = (node: string, input: Record<string, unknown> | undefined): string => {
    const path = typeof input?.path === 'string' ? input.path : ''
    const workspace = typeof input?.workspace === 'string' ? input.workspace : undefined
    if (workspace === undefined || path.startsWith('/')) return path
    const root = findRow(node, workspace)?.path ?? ''
    return root === '' ? path : `${root}/${path}`
  }

  const rpc: RpcPort = {
    async request<T>(
      node: string,
      method: string,
      params: unknown,
      options?: {
        readonly agent?: string
        readonly binding?: RequestBinding
        readonly beforeSend?: () => void
        readonly deadlineMs?: number
        readonly signal?: AbortSignal
        readonly mirror?: boolean
        readonly onEvent?: (event: unknown) => void
      },
    ): Promise<T> {
      options?.beforeSend?.()
      requests.push({
        node,
        method,
        params,
        agent: options?.agent,
        binding: options?.binding,
      })
      const input = recordOf(params)
      if (method === METHOD_FS_STAT) return { kind: 'file' } as T
      if (method === METHOD_FS_LIST) {
        const listing = { path: '.', entries: [{ name: 'a.txt', kind: 'file', size: 4 }], total: 1 }
        return {
          ...listing,
          page: {
            text: 'directory display',
            first_line: 1,
            last_line: 1,
            total_lines: 1,
            truncated: false,
          },
          program: { status: 'complete', value: listing },
        } as T
      }
      if (method === METHOD_FS_READ) {
        const path = typeof input?.path === 'string' ? input.path : ''
        if (held !== undefined && held.path === path) {
          held.markEntered()
          await held.released
        }
        return {
          path: resolvedPathOf(node, input),
          text: '1:hello',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
          ...(input?.program_bytes !== undefined && readProgram !== undefined
            ? { program: readProgram }
            : {}),
        } as T
      }
      if (method === METHOD_FS_WRITE) {
        return { path: resolvedPathOf(node, input), version: 'v-written' } as T
      }
      if (method === METHOD_WORKSPACE_LIST) {
        return {
          workspaces: (workspaces.get(node) ?? []).map((row) => infoOf(node, row)),
        } as T
      }
      if (method === METHOD_WORKSPACE_OPEN) {
        const name = typeof input?.name === 'string' ? input.name : undefined
        const path = typeof input?.path === 'string' ? input.path : undefined
        const row = findRow(node, name, path)
        if (row === undefined) throw new Error(`workspace open missing ${node}/${name ?? path}`)
        return infoOf(node, row) as T
      }
      if (method === METHOD_WORKSPACE_STATUS) {
        const name = typeof input?.name === 'string' ? input.name : undefined
        const row = findRow(node, name)
        if (row === undefined) throw new Error(`workspace status missing ${node}/${name}`)
        return {
          ...infoOf(node, row),
          page: {
            text: '1:repo',
            first_line: 1,
            last_line: 1,
            total_lines: 1,
            truncated: false,
          },
        } as T
      }
      if (method === METHOD_MCP_START) return { servers: [] } as T
      if (method === METHOD_MCP_LIST) {
        const last = input?.selector !== undefined
        return {
          servers: [
            { server: 'demo-svc', total: 2, tools: [{ name: last ? 'code_mode' : 'first' }] },
          ],
          page: last
            ? { text: '', first_line: 2, last_line: 2, total_lines: 2, truncated: false }
            : {
                text: '',
                first_line: 1,
                last_line: 1,
                total_lines: 2,
                truncated: true,
                next_selector: ['2-2'],
              },
        } as T
      }
      if (method === METHOD_MCP_DESCRIBE) {
        return {
          tool: {
            name: 'code_mode',
            inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
          },
          page: { text: '', first_line: 1, last_line: 1, total_lines: 100, truncated: true },
        } as T
      }
      if (method === METHOD_MCP_CALL) {
        if (input?.tool === 'missing') {
          throw new SigilError('mcp_unavailable', 'the MCP tool is unavailable')
        }
        const value = {
          isError: true,
          content: [{ type: 'text', text: 'business rejection' }],
          structuredContent: input?.arguments,
        }
        return {
          value,
          facts: {
            bytes_seen: 18,
            bytes_kept: 18,
            total_lines: 1,
            head_dropped: false,
            partial_first_line: false,
            source_complete: true,
          },
          program: { status: 'complete', value },
        } as T
      }
      if (method === METHOD_MCP_RESOURCE) {
        const raw = {
          contents: [
            { uri: 'memo://text', mimeType: 'text/plain', text: 'all lines' },
            { uri: 'memo://blob', mimeType: 'image/png', blob: 'AAAABBBB' },
          ],
        }
        const value = {
          server: 'demo-svc',
          contents: [
            { uri: 'memo://text', mimeType: 'text/plain' },
            { uri: 'memo://blob', mimeType: 'image/png' },
          ],
          page: {
            text: '1:partial',
            first_line: 1,
            last_line: 1,
            total_lines: 2101,
            truncated: true,
            next_selector: ['folded:2-2101'],
          },
        }
        const size = Buffer.byteLength(JSON.stringify(raw))
        const programBytes =
          typeof input?.program_bytes === 'number' ? input?.program_bytes : undefined
        return {
          value,
          facts: {
            bytes_seen: 9,
            bytes_kept: 9,
            total_lines: 2101,
            head_dropped: false,
            partial_first_line: false,
            source_complete: false,
          },
          ...(programBytes === undefined
            ? {}
            : {
                program:
                  programBytes >= size
                    ? { status: 'complete', value: raw }
                    : { status: 'limit', reason: 'program_bytes' },
              }),
        } as T
      }
      if (method === METHOD_SHELL_RUN) {
        const value = { stdout: 'before exit\r\n', stderr: '', exit_code: 7, signal: null }
        return {
          resolved_as: 'bash',
          tail: { stdout: value.stdout, stderr: '' },
          facts: { exit_code: 7, source_complete: true },
          program: { status: 'complete', value },
        } as T
      }
      throw new Error(`unexpected rpc ${node} ${method}`)
    },
  }

  const registry: NodeRegistryPort = {
    async list() {
      return [...nodeIds.entries()].map(([name, nodeId]) => ({ name, online: true, nodeId }))
    },
    async info(name) {
      const nodeId = nodeIds.get(name)
      return nodeId === undefined ? undefined : { name, online: true, nodeId }
    },
    nodeId: (name) => nodeIds.get(name),
  }

  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    global: global ?? {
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
    image: {
      async read() {
        throw new Error('image reads are not part of dispatch tests')
      },
    },
    wait: {
      async settle() {
        return {
          jobs: [],
          subagents: [],
          pendingJobs: [],
          pendingSubagents: [],
          outcome: 'ready',
        }
      },
    },
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const arcanist = createArcanist(ports)
  const specs = new Map(arcanist.toolSpecs.map((spec) => [spec.name, spec]))

  const call = (name: string, args: object, options: CallOptions = {}) => {
    const spec = specs.get(name)
    if (spec === undefined) throw new Error(`missing spec ${name}`)
    return spec.execute(
      args,
      arcanist.contextFor({
        agentId: options.agent ?? 'parent',
        signal: options.signal ?? new AbortController().signal,
        log: () => {},
        ...(options.program === undefined ? {} : { program: options.program }),
      }),
    )
  }

  const seed = async (target = 'ws:repo'): Promise<void> => {
    const listed = await call('ws_ls', {})
    expect(listed.isError).toBeUndefined()
    const set = await call('set_default_target', { target })
    expect(set.isError).toBeUndefined()
  }

  const holdRead = (path: string): ReadGate => {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    held = {
      path,
      markEntered: () => entered.resolve(),
      released: released.promise,
    }
    return { entered: entered.promise, open: () => released.resolve() }
  }

  return {
    access,
    arcanist,
    nodeIds,
    workspaces,
    requests,
    call,
    seed,
    holdRead,
    setReadProgram(program: ProgramData | undefined): void {
      readProgram = program
    },
  }
}

function programRunner(arcanist: Arcanist, budget: ProgramBudget, agentId = 'parent') {
  const session = new ProgramSession(arcanist)
  const call = { agentId, signal: new AbortController().signal, log: () => {} }
  return (
    method: string,
    args: Record<string, unknown> = {},
    options: { target?: string; handle?: number; maxBytes?: number } = {},
  ) =>
    session
      .invoke(
        { ...call, program: programFor(budget, { maxBytes: options.maxBytes ?? 32_768 }) },
        { target: options.target ?? 'ws:repo', handle: options.handle ?? 1, method, args },
      )
      .then(programValue)
}

describe('target program SDK', () => {
  it('returns raw file, directory, and nonzero shell results', async () => {
    const h = createHarness()
    const budget = makeBudget()
    try {
      await h.seed()
      h.setReadProgram({ status: 'complete', value: '  original\r\n' })
      const run = programRunner(h.arcanist, budget)
      await expect(run('fs.readFile', { path: 'a.txt' })).resolves.toBe('  original\r\n')
      await expect(run('fs.readdir', { path: '.' })).resolves.toEqual({
        path: '.',
        entries: [{ name: 'a.txt', kind: 'file', size: 4 }],
        total: 1,
      })
      await expect(run('shell', { command: 'exit 7' })).resolves.toEqual({
        stdout: 'before exit\r\n',
        stderr: '',
        exit_code: 7,
        signal: null,
      })
      h.setReadProgram({ status: 'partial', value: 'tail', reason: 'incomplete' })
      await expect(run('fs.readFile', { path: 'partial.txt' })).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'incomplete', partial: 'tail' },
      })
    } finally {
      budget.close()
    }
  })

  it('discovers the complete same-target catalog and keeps independent MCP business errors', async () => {
    const h = createHarness()
    const budget = makeBudget()
    try {
      await h.seed()
      const run = programRunner(h.arcanist, budget)
      await expect(run('tools')).resolves.toMatchObject({
        builtin: expect.arrayContaining([{ name: 'fs.readFile', description: expect.any(String) }]),
        mcp: [{ server: 'demo-svc', total: 2, tools: [{ name: 'first' }, { name: 'code_mode' }] }],
      })
      await expect(run('mcp_ls', {}, { maxBytes: 16 })).rejects.toMatchObject({
        code: 'result_too_large',
        data: { reason: 'program_bytes' },
      })
      await expect(run('describe', { name: 'demo-svc/code_mode' })).resolves.toEqual({
        tool: {
          name: 'code_mode',
          inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        },
      })
      const args = {
        server: 'demo-svc',
        tool: 'code_mode',
        arguments: { target: 'business', selector: ['x'] },
      }
      await expect(run('mcp_tool_call', args)).resolves.toEqual({
        isError: true,
        content: [{ type: 'text', text: 'business rejection' }],
        structuredContent: { target: 'business', selector: ['x'] },
      })
      await expect(run('mcp_tool_call', { ...args, tool: 'missing' })).rejects.toMatchObject({
        code: 'mcp_unavailable',
      })
      const before = h.requests.length
      await expect(run('mcp_tool_call', { ...args, target: 'ws:other' })).rejects.toMatchObject({
        code: 'bad_frame',
        data: { field: 'target' },
      })
      await expect(run('fs.readFile', { path: 'a.txt', selector: ['raw'] })).rejects.toMatchObject({
        code: 'bad_frame',
        data: { field: 'selector' },
      })
      await expect(run('code_mode', { code: 'throw 1' })).rejects.toMatchObject({
        code: 'bad_frame',
        data: { field: 'method' },
      })
      expect(h.requests).toHaveLength(before)
    } finally {
      budget.close()
    }
  })

  it('returns raw MCP resource contents through the program channel without display paging', async () => {
    const h = createHarness()
    const budget = makeBudget()
    try {
      await h.seed()
      const run = programRunner(h.arcanist, budget)
      await expect(run('mcp_res', { server: 'demo-svc', uri: 'memo://pair' })).resolves.toEqual({
        contents: [
          { uri: 'memo://text', mimeType: 'text/plain', text: 'all lines' },
          { uri: 'memo://blob', mimeType: 'image/png', blob: 'AAAABBBB' },
        ],
      })
      const requested = h.requests.filter((entry) => entry.method === METHOD_MCP_RESOURCE)
      expect(requested).toHaveLength(1)
      expect(requested[0]?.params).toMatchObject({
        server: 'demo-svc',
        uri: 'memo://pair',
        program_bytes: 32_768,
      })
      await expect(
        run('mcp_res', { server: 'demo-svc', uri: 'memo://pair' }, { maxBytes: 8 }),
      ).rejects.toMatchObject({
        code: 'result_too_large',
        data: { reason: 'program_bytes' },
      })
    } finally {
      budget.close()
    }
  })

  it('rechecks a queued receiver after revocation and refuses a rebound handle', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const run = programRunner(h.arcanist, budget)
      const gate = h.holdRead('hold.txt')
      const holding = run('fs.readFile', { path: 'hold.txt' })
      await gate.entered
      const queued = expect(run('fs.readFile', { path: 'queued.txt' })).rejects.toMatchObject({
        code: 'target_denied',
      })
      expect(budget.snapshot().queued).toBe(1)
      await h.access.registerManaged('parent', { permissions: { allow: [] } })
      const sent = h.requests.length
      gate.open()
      await expect(holding).resolves.toBe('hello')
      await queued
      await expect(run('fs.readFile', { path: 'a.txt' })).rejects.toMatchObject({
        code: 'target_denied',
      })
      expect(h.requests).toHaveLength(sent)

      h.access.registerRoot('parent')
      h.workspaces.set('alpha', [
        { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-2' },
      ])
      await expect(
        h.call('ws_open', { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' }),
      ).resolves.not.toHaveProperty('isError')
      const rebound = h.requests.length
      await expect(run('fs.readFile', { path: 'a.txt' })).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(h.requests).toHaveLength(rebound)
      await expect(run('fs.readFile', { path: 'a.txt' }, { handle: 2 })).resolves.toBe('hello')
    } finally {
      budget.close()
    }
  })

  it('refuses expired file evidence even after another Agent observes the unchanged file', async () => {
    const h = createHarness()
    const budget = makeBudget()
    await h.seed()
    vi.useFakeTimers()
    try {
      const first = programRunner(h.arcanist, budget)
      const second = programRunner(h.arcanist, budget, 'child')
      const path = { path: 'a.txt' }
      const write = { ...path, content: 'replacement' }
      await expect(first('fs.readFile', path)).resolves.toBe('hello')
      vi.advanceTimersByTime(FS_WATCH_TTL_MS + 1)
      await expect(second('fs.readFile', path)).resolves.toBe('hello')
      const dispatched = h.requests.length
      await expect(first('fs.writeFile', write)).rejects.toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'watch_expired' },
      })
      expect(h.requests).toHaveLength(dispatched)
      await expect(first('fs.readFile', path)).resolves.toBe('hello')
      await expect(first('fs.writeFile', write)).resolves.toMatchObject({ version: 'v-written' })
    } finally {
      budget.close()
      vi.useRealTimers()
    }
  })

  it('uses only complete observations from the current session to replace or remove a file', async () => {
    let file: { body: string; updatedAt: number } | undefined = {
      body: 'original\r\n',
      updatedAt: 1,
    }
    const store: GlobalStorePort = {
      async list() {
        return []
      },
      async read(path) {
        if (path !== 'AGENTS.md') return { body: 'other file', updatedAt: 1 }
        if (file === undefined) throw new CoreError('path_invalid', 'not found')
        return file
      },
      async write(_path, body, expected) {
        if (expected === null && file !== undefined) {
          throw new CoreError('precondition_failed', 'file already exists', {
            reason: 'already_exists',
          })
        }
        if (typeof expected === 'string' && expected !== String(file?.updatedAt)) {
          throw new CoreError('precondition_failed', 'file changed', { reason: 'stale_version' })
        }
        return (file = { body, updatedAt: (file?.updatedAt ?? 0) + 1 })
      },
      async delete(path, proofFor) {
        const expected = proofFor?.(path)
        if (expected !== undefined && expected !== String(file?.updatedAt)) {
          throw new CoreError('precondition_failed', 'file changed', { reason: 'stale_version' })
        }
        file = undefined
      },
    }
    const h = createHarness(store)
    const budget = makeBudget({ maxCalls: Number.POSITIVE_INFINITY })
    try {
      const run = programRunner(h.arcanist, budget)
      const target = { target: 'global' }
      const path = { path: 'AGENTS.md' }
      await expect(run('fs.readFile', path, { ...target, maxBytes: 3 })).rejects.toMatchObject({
        code: 'result_too_large',
      })
      await expect(run('fs.rm', path, target)).rejects.toMatchObject({
        data: { reason: 'not_observed' },
      })
      await expect(
        run('fs.writeFile', { ...path, content: 'unsafe' }, target),
      ).rejects.toMatchObject({
        data: { reason: 'already_exists' },
      })
      await expect(run('fs.readFile', path, target)).resolves.toBe('original\r\n')
      const otherSession = programRunner(h.arcanist, budget)
      await expect(otherSession('fs.rm', path, target)).rejects.toMatchObject({
        data: { reason: 'not_observed' },
      })
      await store.write(path.path, 'external change')
      await expect(run('fs.rm', path, target)).rejects.toMatchObject({
        data: { reason: 'stale_version' },
      })
      await expect(
        run('fs.writeFile', { ...path, content: 'stale' }, target),
      ).rejects.toMatchObject({
        data: { reason: 'stale_version' },
      })
      await expect(run('fs.readFile', path, target)).resolves.toBe('external change')
      await expect(
        run('fs.writeFile', { ...path, content: 'updated' }, target),
      ).resolves.toMatchObject({ file: path.path })
      await expect(run('fs.rm', path, target)).resolves.toEqual({ file: path.path, deleted: true })
      expect(file).toBeUndefined()

      await store.write(path.path, 'fresh incarnation')
      await expect(run('fs.readFile', path, target)).resolves.toBe('fresh incarnation')
      const directory = `skills/evidence/${'segment/'.repeat(500)}`
      const distinct = Math.ceil(MAX_PROGRAM_BYTES / (2 * directory.length))
      await Promise.all(
        Array.from({ length: distinct }, (_, i) =>
          run('fs.readFile', { path: `${directory}${i}.md` }, target),
        ),
      )
      await expect(run('fs.rm', path, target)).rejects.toMatchObject({
        data: { reason: 'not_observed' },
      })
      expect(file).toMatchObject({ body: 'fresh incarnation' })
    } finally {
      budget.close()
    }
  })
})
describe('dispatch B4 authority around the budget queue', () => {
  it('keeps a queued write on its pinned default while a new write uses the changed default', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'fresh.txt', content: 'old-default' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      const changed = await h.call(
        'set_default_target',
        { target: 'ws:other' },
        { agent: 'parent' },
      )
      expect(changed.isError).toBeUndefined()

      gate.open()
      const [heldRead, oldWrite] = await Promise.all([holder, queued])
      expect(heldRead.isError).toBeUndefined()
      expect(oldWrite.isError).toBeUndefined()

      const newWrite = await h.call(
        'write',
        { path: 'fresh.txt', content: 'new-default' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(newWrite.isError).toBeUndefined()

      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(2)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-1' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'fresh.txt',
        content: 'old-default',
        precondition: { kind: 'absent' },
      })
      expect(writes[1]).toMatchObject({
        node: 'beta',
        agent: 'parent',
        binding: { node_id: 'beta-id', workspace: 'other', registration: 'reg-beta-1' },
      })
      expect(writes[1]?.params).toMatchObject({
        workspace: 'other',
        path: 'fresh.txt',
        content: 'new-default',
        precondition: { kind: 'absent' },
      })

      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(3)
      expect(snapshot.completed).toBe(3)
      expect(snapshot.running).toBe(0)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(0)
      expect(snapshot.queuedPeak).toBe(1)
      expect(snapshot.agents['parent']).toMatchObject({ peak: 1, calls: 3, dispatched: 3 })
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after the Agent is revoked while it waits', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'revoked.txt', content: 'nope' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      await h.access.remove('parent')
      gate.open()
      expect((await holder).isError).toBeUndefined()
      const denied = await queued
      expect(denied.isError).toBe(true)
      expect(denied.value).toMatchObject({ code: 'target_denied' })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.calls).toBeGreaterThan(snapshot.dispatched)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledQueued).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const retry = await h.call(
        'write',
        { path: 'revoked.txt', content: 'again' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(retry.isError).toBe(true)
      expect(retry.value).toMatchObject({ code: 'target_denied' })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after a same-root rebind and binds a new write to the new registration', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'rebind.txt', content: 'stale' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      h.workspaces.set('alpha', [
        { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-2' },
      ])
      const rebound = await h.call(
        'ws_open',
        { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' },
        { agent: 'parent' },
      )
      expect(rebound.isError).toBeUndefined()

      gate.open()
      expect((await holder).isError).toBeUndefined()
      const stale = await queued
      expect(stale.isError).toBe(true)
      expect(stale.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const fresh = await h.call(
        'write',
        { path: 'rebind.txt', content: 'fresh' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(fresh.isError).toBeUndefined()
      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-2' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'rebind.txt',
        content: 'fresh',
        precondition: { kind: 'absent' },
      })
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('dispatches no queued write after the node identity changes and binds a new write to the replacement', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const queued = h.call(
        'write',
        { path: 'node.txt', content: 'stale' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      await Promise.resolve()
      expect(budget.snapshot().queued).toBe(1)

      h.nodeIds.set('alpha', 'alpha-id-2')
      h.workspaces.set('alpha', [
        { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-new' },
      ])
      const relisted = await h.call('ws_ls', {}, { agent: 'parent' })
      expect(relisted.isError).toBeUndefined()

      gate.open()
      expect((await holder).isError).toBeUndefined()
      const stale = await queued
      expect(stale.isError).toBe(true)
      expect(stale.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'stale_registration' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)

      const fresh = await h.call(
        'write',
        { path: 'node.txt', content: 'fresh' },
        { agent: 'parent', program: programFor(budget, { version: null }) },
      )
      expect(fresh.isError).toBeUndefined()
      const writes = h.requests.filter((request) => request.method === METHOD_FS_WRITE)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({
        node: 'alpha',
        agent: 'parent',
        binding: { node_id: 'alpha-id-2', workspace: 'repo', registration: 'reg-alpha-new' },
      })
      expect(writes[0]?.params).toMatchObject({
        workspace: 'repo',
        path: 'node.txt',
        content: 'fresh',
        precondition: { kind: 'absent' },
      })
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(3)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.withdrawn).toBe(1)
      expect(snapshot.cancelledDispatched).toBe(0)
    } finally {
      budget.close()
    }
  })
})

describe('dispatch C1 bounded execution', () => {
  it('cancels a queued call and dispatches nothing for it after the holder settles', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1 })
    try {
      await h.seed()
      const gate = h.holdRead('hold.txt')
      const holder = h.call(
        'read',
        { path: 'hold.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const cancel = new AbortController()
      const cancelled = h.call(
        'write',
        { path: 'cancelled.txt', content: 'never' },
        {
          agent: 'parent',
          signal: cancel.signal,
          program: programFor(budget, { version: null }),
        },
      )
      await Promise.resolve()
      let snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(1)

      cancel.abort()
      const outcome = await cancelled
      expect(outcome.isError).toBe(true)
      expect(outcome.value).toMatchObject({
        code: 'cancelled',
        data: { reason: 'aborted', dispatched: false },
      })
      snapshot = budget.snapshot()
      expect(snapshot.queued).toBe(0)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.cancelledQueued).toBe(1)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelledDispatched).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      expect(snapshot.running).toBe(1)
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])

      gate.open()
      expect((await holder).isError).toBeUndefined()
      await Promise.resolve()
      snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(0)
      expect(snapshot.cancelled).toBe(1)
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
    } finally {
      budget.close()
    }
  })

  it('returns a clearly limited result for aggregate byte overflow without retrying the read', async () => {
    const h = createHarness()
    const budget = makeBudget({ maxBytes: 4 })
    try {
      await h.seed()
      h.setReadProgram({ status: 'complete', value: '0123456789' })
      const result = await h.call(
        'read',
        { path: 'big.txt' },
        { agent: 'parent', program: programFor(budget, { maxBytes: 1024 }) },
      )
      expect(result.isError).toBeUndefined()
      expect(result.program).toEqual({ status: 'limit', reason: 'total_bytes' })
      expect(result.program?.value).toBeUndefined()
      const reads = h.requests.filter((request) => request.method === METHOD_FS_READ)
      expect(reads).toHaveLength(1)
      expect(reads[0]?.params).toMatchObject({ path: 'big.txt', program_bytes: 1024 })
      const snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(1)
      expect(snapshot.dispatched).toBe(1)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(0)
      expect(snapshot.withdrawn).toBe(0)
      expect(snapshot.cancelled).toBe(0)
    } finally {
      budget.close()
    }
  })

  it('does not publish an observation from a read whose aggregate budget overflowed to a later write', async () => {
    const h = createHarness()
    const firstBudget = makeBudget({ maxBytes: 4 })
    const nextBudget = makeBudget({ maxBytes: 1_048_576 })
    try {
      await h.seed()
      h.setReadProgram({ status: 'complete', value: '0123456789' })
      const overflow = await h.call(
        'read',
        { path: 'file.txt' },
        { agent: 'parent', program: programFor(firstBudget, { maxBytes: 1024 }) },
      )
      expect(overflow.isError).toBeUndefined()
      expect(overflow.program).toEqual({ status: 'limit', reason: 'total_bytes' })
      expect(firstBudget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 1,
        completed: 1,
        running: 0,
        withdrawn: 0,
        cancelled: 0,
      })

      const write = await h.call(
        'write',
        { path: 'file.txt', content: 'new' },
        { agent: 'parent', program: programFor(nextBudget, { version: 'v1' }) },
      )
      expect(write.isError).toBe(true)
      expect(write.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: 'not_observed' },
      })
      expect(h.requests.filter((request) => request.method === METHOD_FS_WRITE)).toEqual([])
      expect(h.requests.filter((request) => request.method === METHOD_FS_READ)).toHaveLength(1)
      expect(nextBudget.snapshot()).toMatchObject({
        calls: 1,
        dispatched: 0,
        completed: 0,
        withdrawn: 1,
      })
    } finally {
      firstBudget.close()
      nextBudget.close()
    }
  })

  it('records concurrent peaks across agents and lets a second agent finish while the first is held', async () => {
    const h = createHarness()
    const budget = makeBudget({ perAgent: 1, perNode: 2, perService: 2 })
    try {
      await h.seed()
      const gate = h.holdRead('slow.txt')
      const slow = h.call(
        'read',
        { path: 'slow.txt' },
        { agent: 'parent', program: programFor(budget) },
      )
      await gate.entered
      const fast = await h.call(
        'read',
        { target: 'ws:repo', path: 'fast.txt' },
        { agent: 'child', program: programFor(budget) },
      )
      expect(fast.isError).toBeUndefined()

      let snapshot = budget.snapshot()
      expect(snapshot.calls).toBe(2)
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(1)
      expect(snapshot.running).toBe(1)
      expect(snapshot.queued).toBe(0)
      expect(snapshot.agents['parent']).toMatchObject({
        running: 1,
        peak: 1,
        calls: 1,
        dispatched: 1,
      })
      expect(snapshot.agents['child']).toMatchObject({
        running: 0,
        peak: 1,
        calls: 1,
        dispatched: 1,
      })
      expect(snapshot.nodes['alpha']).toMatchObject({
        running: 1,
        peak: 2,
        calls: 2,
        dispatched: 2,
      })
      expect(
        Object.values(snapshot.services).some(
          (service) => service.peak === 2 && service.calls === 2 && service.dispatched === 2,
        ),
      ).toBe(true)

      gate.open()
      expect((await slow).isError).toBeUndefined()
      snapshot = budget.snapshot()
      expect(snapshot.dispatched).toBe(2)
      expect(snapshot.completed).toBe(2)
      expect(snapshot.running).toBe(0)
      expect(snapshot.nodes['alpha']?.peak).toBe(2)

      const fastRequest = h.requests.find((request) => {
        const params = recordOf(request.params)
        return request.method === METHOD_FS_READ && params?.path === 'fast.txt'
      })
      expect(fastRequest).toMatchObject({
        node: 'alpha',
        agent: 'child',
        binding: { node_id: 'alpha-id', workspace: 'repo', registration: 'reg-alpha-1' },
      })
    } finally {
      budget.close()
    }
  })
})
