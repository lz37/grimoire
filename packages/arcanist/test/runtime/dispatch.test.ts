import {
  FS_WATCH_TTL_MS,
  MAX_PROGRAM_BYTES,
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_JOB_LIST,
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
import { isRecord } from '#arcanist/domain/json'
import { formatTarget } from '#arcanist/domain/target'
import {
  MEMORY_PREFLIGHT_CONCURRENCY,
  MEMORY_PREFLIGHT_DEADLINE_MS,
  ProgramSession,
  programValue,
} from '#arcanist/program/session'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { createArcanist } from '#arcanist/runtime/compose'

import { rpcFixture } from '../support/rpc.js'
import { unusedWait } from '../support/wait.js'

import type { MemoryRequest, MemoryResult } from 'legendlore'
import type { RequestBinding } from 'sigil'

import type { MemoryBinding, MemoryCall, MemoryPort } from '#arcanist/ports/memory'
import type { GlobalStorePort, HostResultPort, NodeRegistryPort } from '#arcanist/ports/types'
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

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isRecord(value) ? value : undefined
}

function sortedKeys(record: Readonly<Record<string, unknown>>): string[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts the fresh Object.keys array
  return Object.keys(record).sort()
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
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

function createHarness(
  global?: GlobalStorePort,
  memory?: MemoryPort,
  hostResults?: HostResultPort,
) {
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
  let heldMcp:
    | {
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

  const resolvedPathOf = (
    node: string,
    input: Readonly<Record<string, unknown>> | undefined,
  ): string => {
    const path = typeof input?.path === 'string' ? input.path : ''
    const workspace = typeof input?.workspace === 'string' ? input.workspace : undefined
    if (workspace === undefined || path.startsWith('/')) return path
    const root = findRow(node, workspace)?.path ?? ''
    return root === '' ? path : `${root}/${path}`
  }

  const rpc = rpcFixture(async (node, method, params, options) => {
    options?.beforeSend?.()
    requests.push({
      node,
      method,
      params,
      agent: options?.agent,
      binding: options?.binding,
    })
    const input = recordOf(params)
    if (method === METHOD_FS_STAT) return { kind: 'file' }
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
      }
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
      }
    }
    if (method === METHOD_FS_WRITE) {
      return { path: resolvedPathOf(node, input), version: 'v-written' }
    }
    if (method === METHOD_WORKSPACE_LIST) {
      return {
        workspaces: (workspaces.get(node) ?? []).map((row) => infoOf(node, row)),
      }
    }
    if (method === METHOD_WORKSPACE_OPEN) {
      const name = typeof input?.name === 'string' ? input.name : undefined
      const path = typeof input?.path === 'string' ? input.path : undefined
      const row = findRow(node, name, path)
      if (row === undefined) throw new Error(`workspace open missing ${node}/${name ?? path}`)
      return infoOf(node, row)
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
      }
    }
    if (method === METHOD_MCP_START) return { servers: [] }
    if (method === METHOD_MCP_LIST) {
      if (heldMcp !== undefined) {
        heldMcp.markEntered()
        await heldMcp.released
      }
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
      }
    }
    if (method === METHOD_MCP_DESCRIBE) {
      return {
        tool: {
          name: 'code_mode',
          inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        },
        page: { text: '', first_line: 1, last_line: 1, total_lines: 100, truncated: true },
      }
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
      }
    }
    if (method === METHOD_JOB_LIST) {
      return {
        jobs: [
          {
            id: node === 'alpha' ? '3-1' : '3-2',
            kind: 'bash',
            status: 'running',
            label: `job on ${node}`,
            started_at: 1,
            bytes: 0,
            lines: 0,
          },
        ],
        total: 1,
      }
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
      }
    }
    if (method === METHOD_SHELL_RUN) {
      const value = { stdout: 'before exit\r\n', stderr: '', exit_code: 7, signal: null }
      return {
        resolved_as: 'bash',
        tail: { stdout: value.stdout, stderr: '' },
        facts: { exit_code: 7, source_complete: true },
        program: { status: 'complete', value },
      }
    }
    throw new Error(`unexpected rpc ${node} ${method}`)
  })

  const registry: NodeRegistryPort = {
    async list() {
      return [...nodeIds.entries()].map(([name, nodeId]) => ({ name, online: true, nodeId }))
    },
    async info(name) {
      const nodeId = nodeIds.get(name)
      return nodeId === undefined ? undefined : { name, online: true, nodeId }
    },
    nodeId: (name) => nodeIds.get(name),
    aliases: () => nodeIds.keys(),
  }

  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    ...(memory === undefined ? {} : { memory }),
    ...(hostResults === undefined ? {} : { hostResults }),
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
    wait: unusedWait,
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

  const holdMcp = (): ReadGate => {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    heldMcp = {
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
    holdMcp,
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
      const tools = await run('tools')
      expect(tools).toMatchObject({
        mcp: [{ server: 'demo-svc', total: 2, tools: [{ name: 'first' }, { name: 'code_mode' }] }],
      })
      const builtin = recordOf(tools)?.builtin
      expect(isUnknownArray(builtin)).toBe(true)
      if (!isUnknownArray(builtin)) throw new Error('tools result has no builtin list')
      const readFile = builtin.map(recordOf).find((entry) => entry?.name === 'fs.readFile')
      expect(readFile).toBeDefined()
      expect(typeof readFile?.description).toBe('string')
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
      async delete(path, guard) {
        const expected = guard?.versions[path]
        if (guard !== undefined && expected === undefined) {
          throw new CoreError('precondition_failed', 'file not observed', {
            reason: 'not_observed',
            path,
          })
        }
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
      const skill = `evidence-${'s'.repeat(4000)}`
      const firstEvidence = `skills/${skill}-0/SKILL.md`
      const distinct = Math.ceil(MAX_PROGRAM_BYTES / (2 * firstEvidence.length))
      await Promise.all(
        Array.from({ length: distinct }, (_, index) =>
          run('fs.readFile', { path: `skills/${skill}-${String(index)}/SKILL.md` }, target),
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
        precondition: { kind: 'explicit_absent' },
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
        precondition: { kind: 'explicit_absent' },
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
        precondition: { kind: 'explicit_absent' },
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
        precondition: { kind: 'explicit_absent' },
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

function memoryHarness(capabilities?: MemoryPort['capabilities'], hostResults?: HostResultPort) {
  const executed: Array<{
    readonly agentId: string
    readonly binding: MemoryCall
    readonly request: MemoryRequest
  }> = []
  const prepared: Array<{ readonly agentId: string; readonly binding: MemoryBinding }> = []
  let writable: ((agentId: string) => boolean) | undefined
  let available: ((binding: MemoryBinding, agentId: string) => boolean) | undefined
  let identity: ((binding: MemoryBinding) => string | undefined) | undefined
  let generation = 0
  let prepare:
    | ((binding: MemoryBinding, agentId: string, signal: AbortSignal) => Promise<boolean>)
    | undefined
  const port: MemoryPort = {
    ...(capabilities === undefined ? {} : { capabilities }),
    canWrite: (agentId) => (writable === undefined ? agentId === 'parent' : writable(agentId)),
    capture() {
      const current = generation
      return () => {
        if (current !== generation) {
          throw new CoreError('target_denied', 'memory mode changed', {
            reason: 'memory_mode_changed',
          })
        }
      }
    },
    available: (binding, agentId) => available === undefined || available(binding, agentId),
    identity: (binding) => identity?.(binding),
    async prepare(binding, agentId, signal) {
      prepared.push({ agentId, binding })
      return prepare === undefined || (await prepare(binding, agentId, signal))
    },
    async execute(call, request): Promise<MemoryResult> {
      executed.push({ agentId: call.agentId, binding: call, request })
      if (request.action === 'recall') {
        if (capabilities?.sourceDelete) {
          return {
            source: 'external',
            items: [{ id: 'prior', kind: 'observation', text: 'Use pnpm', actions: [] }],
          }
        }
        return {
          source: 'local',
          items: [
            {
              id: 'memory-1',
              revision: 'rev-1',
              kind: 'record',
              text: 'build uses pnpm',
              time: '2026-01-01T00:00:00.000Z',
              actions: ['recall', 'memory_edit', 'forget', 'memory_delete'],
            },
          ],
        }
      }
      return { source: 'local', id: 'memory-1', revision: 'rev-1', status: 'saved' }
    },
  }
  const h = createHarness(undefined, port, hostResults)
  return {
    h,
    executed,
    prepared,
    setWritable(next: (agentId: string) => boolean): void {
      writable = next
    },
    setAvailable(next: (binding: MemoryBinding, agentId: string) => boolean): void {
      available = next
    },
    setIdentity(next: (binding: MemoryBinding) => string | undefined): void {
      identity = next
    },
    setPrepare(
      next: (binding: MemoryBinding, agentId: string, signal: AbortSignal) => Promise<boolean>,
    ): void {
      prepare = next
    },
    invalidateMode(): void {
      generation += 1
    },
  }
}

function memoryRunner(arcanist: Arcanist, agentId: string) {
  const session = new ProgramSession(arcanist)
  const call = { agentId, signal: new AbortController().signal, log: () => {} }
  const program = { maxBytes: 32_768 }
  let tokens: Readonly<Record<string, string>> = {}
  const handles = new Map<number, string | undefined>()
  return {
    session,
    call,
    table: async (grant?: () => void) => {
      const table = await session.methodTable({ ...call, program }, grant)
      tokens = table.tokens ?? {}
      return table
    },
    run: (
      method: string,
      args: Record<string, unknown> = {},
      options: { target?: string; handle?: number; generation?: string } = {},
    ) => {
      const target = options.target ?? 'ws:repo'
      const handle = options.handle ?? 1
      let generation: string | undefined
      if (handles.has(handle)) {
        generation = handles.get(handle)
      } else {
        generation = options.generation ?? tokens[target]
        handles.set(handle, generation)
      }
      return session
        .invoke({ ...call, program }, { target, handle, method, args, generation })
        .then(programValue)
    },
  }
}

function builtinNames(value: unknown): string[] {
  const row = recordOf(value)
  return Array.isArray(row?.builtin) ? row.builtin.map((item) => String(recordOf(item)?.name)) : []
}

it.each([undefined, 'global'])(
  'lists jobs across nodes with default %s and memory disabled',
  async (target) => {
    const { call, access } = createHarness()
    if (target === 'global') await access.setDefaultTarget('parent', { kind: 'global' })
    const output = await call('job_ls', {})
    expect(output.isError).toBeUndefined()
    expect(output.value).toMatchObject({ total: 2 })
    expect(output.text).toContain('job on alpha')
    expect(output.text).toContain('job on beta')
  },
)

describe('memory target-set admission', () => {
  it('admits one canonical set per direct request and falls back only when recall omits targets', async () => {
    const { h, executed } = memoryHarness()
    await h.seed()

    await expect(h.call('recall', { query: 'build' })).resolves.toMatchObject({
      value: { source: 'local' },
    })
    expect(executed[0]?.binding.bindings).toMatchObject([
      {
        target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
        registration: 'reg-alpha-1',
      },
    ])
    await expect(
      h.call('recall', {
        targets: ['ws:repo', 'node:alpha', 'global', 'node:alpha'],
        match: 'all',
      }),
    ).resolves.toMatchObject({ value: { source: 'local' } })
    expect(executed[1]).toMatchObject({
      binding: {
        target: { kind: 'global' },
        bindings: [
          { target: { kind: 'global' } },
          { target: { kind: 'node', node: 'alpha' }, nodeId: 'alpha-id' },
          {
            target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
            nodeId: 'alpha-id',
            root: '/roots/alpha/repo',
            registration: 'reg-alpha-1',
          },
        ],
      },
      request: { action: 'recall', match: 'all' },
    })

    for (const [name, args] of [
      ['recall', { targets: [] }],
      ['recall', { target: 'global' }],
      ['retain', { text: 'no explicit targets' }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Check each malformed request against the same live default.
      await expect(h.call(name, args)).resolves.toMatchObject({
        isError: true,
        value: { code: 'bad_frame' },
      })
    }
    await h.call('set_default_target', {})
    await expect(h.call('recall', {})).resolves.toMatchObject({
      isError: true,
      value: { code: 'target_invalid', data: { reason: 'target_missing' } },
    })
    expect(executed).toHaveLength(2)
  })

  it('does not read or write a permitted subset when another target is denied', async () => {
    const { h, executed } = memoryHarness()
    await h.seed()
    await h.access.registerManaged('parent', {
      permissions: { deny: [{ kind: 'workspace', workspace: 'other' }] },
    })
    const targets = ['global', 'ws:other']
    await expect(h.call('recall', { targets, match: 'all' })).resolves.toMatchObject({
      isError: true,
      value: { code: 'target_denied' },
    })
    await expect(h.call('retain', { targets, text: 'not even global' })).resolves.toMatchObject({
      isError: true,
      value: { code: 'target_denied' },
    })
    expect(executed).toEqual([])
  })

  it.each([
    ['direct', 'permissions'],
    ['direct', 'registration'],
    ['program', 'permissions'],
    ['program', 'registration'],
    ['program', 'identity'],
    ['program', 'grant'],
  ])('withdraws a queued %s memory write after %s changes', async (surface, change) => {
    const mem = memoryHarness()
    const { h, executed } = mem
    await h.seed()
    let identity = 'project:/example/old'
    let granted = true
    if (change === 'identity') {
      mem.setIdentity((binding) =>
        formatTarget(binding.target) === 'ws:other' ? identity : undefined,
      )
    }
    const budget = makeBudget({ perAgent: 1 })
    const program = programFor(budget)
    const { session, call } = memoryRunner(h.arcanist, 'parent')
    if (surface === 'program') {
      await session.methodTable({ ...call, program }, () => {
        if (!granted) throw new CoreError('target_denied', 'No active memory grant.')
      })
    }
    const gate = h.holdRead('hold.txt')
    try {
      const holder = h.call('read', { path: 'hold.txt' }, { program })
      await gate.entered
      const args = { targets: ['global', 'ws:other'], text: 'must not save' }
      const queued =
        surface === 'direct'
          ? h.call('retain', args, { program })
          : session.invoke(
              { ...call, program },
              { handle: 1, target: 'memory', method: 'retain', args },
            )
      expect(budget.snapshot().queued).toBe(1)
      if (change === 'permissions') {
        await h.access.registerManaged('parent', {
          permissions: { deny: [{ kind: 'workspace', workspace: 'other' }] },
        })
      } else if (change === 'registration') {
        h.workspaces.set('beta', [
          { name: 'other', path: '/roots/beta/other', registration: 'reg-beta-2' },
        ])
        await h.call('ws_ls', {})
      } else if (change === 'identity') {
        identity = 'project:/example/new'
      } else {
        granted = false
      }
      gate.open()
      expect((await holder).isError).toBeUndefined()
      expect(await queued).toMatchObject({
        isError: true,
        value: {
          code:
            change === 'permissions' || change === 'grant'
              ? 'target_denied'
              : 'precondition_failed',
        },
      })
      expect(executed).toEqual([])
      expect(budget.snapshot()).toMatchObject({ dispatched: 1, withdrawn: 1 })
    } finally {
      gate.open()
      budget.close()
    }
  })
})

describe('program memory surface', () => {
  it('projects memory methods by exact target, availability and root role without leaking', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    await mem.h.access.registerManaged('child', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
    })
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const child = memoryRunner(mem.h.arcanist, 'child')

    const rootTable = await root.table()
    expect(rootTable.memory).toEqual(
      expect.arrayContaining(['recall', 'retain', 'memory_edit', 'forget', 'memory_delete']),
    )
    expect(sortedKeys(rootTable.targets ?? {})).toEqual([
      'global',
      'node:alpha',
      'node:beta',
      'ws:other',
      'ws:repo',
    ])
    expect(rootTable.ws).not.toContain('recall')
    expect(rootTable.targets?.['ws:repo']).toEqual(
      expect.arrayContaining(['recall', 'retain', 'memory_edit', 'forget', 'memory_delete']),
    )
    expect(mem.prepared.every(({ binding }) => binding.target.kind === 'workspace')).toBe(true)

    const childTable = await child.table()
    expect(childTable.memory).toEqual(['recall'])
    expect(Object.keys(childTable.targets ?? {})).toEqual(['ws:repo'])
    expect(childTable.targets?.['ws:repo']).toContain('recall')
    expect(childTable.targets?.['ws:repo']).not.toContain('retain')
    expect(childTable.ws).not.toContain('recall')

    const rootTools = await root.run('tools')
    expect(builtinNames(rootTools)).toEqual(
      expect.arrayContaining(['recall', 'retain', 'memory_edit', 'forget', 'memory_delete']),
    )
    const childTools = await child.run('tools')
    expect(builtinNames(childTools)).toContain('recall')
    expect(builtinNames(childTools)).not.toContain('retain')
    expect(builtinNames(childTools)).not.toContain('memory_edit')
    expect(builtinNames(childTools)).not.toContain('forget')
    expect(builtinNames(childTools)).not.toContain('memory_delete')

    const described = recordOf(await root.run('describe', { name: 'retain' }))
    const parameters = recordOf(described?.parameters)
    expect(Object.keys(recordOf(parameters?.properties) ?? {})).toEqual(['text'])
    expect(parameters?.required).toEqual(['text'])
    await expect(child.run('describe', { name: 'retain' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'name' },
    })
    const recalled = recordOf(await child.run('describe', { name: 'recall' }))
    expect(sortedKeys(recordOf(recordOf(recalled?.parameters)?.properties) ?? {})).toEqual([
      'limit',
      'match',
      'query',
      'receipt',
    ])

    mem.setAvailable((binding) => formatTarget(binding.target) !== 'ws:repo')
    const unavailable = builtinNames(await root.run('tools'))
    expect(unavailable).not.toContain('recall')
    expect(unavailable).not.toContain('retain')
    await expect(root.run('recall')).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
    await expect(root.run('fs.readFile', { path: 'a.txt' })).resolves.toBe('hello')
  })

  it('requires an explicit standalone set and rejects denied targets and child writes', async () => {
    const { h, executed } = memoryHarness()
    await h.seed()
    await h.access.registerManaged('child', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
    })
    const root = memoryRunner(h.arcanist, 'parent')
    const child = memoryRunner(h.arcanist, 'child')
    await root.table()
    await child.table()
    const standalone = { target: 'memory', handle: 3 }

    await expect(
      root.run('recall', { targets: ['ws:repo', 'global'], match: 'all' }, standalone),
    ).resolves.toMatchObject({ items: [{ text: 'build uses pnpm' }] })
    expect(executed[0]?.binding.bindings?.map(({ target }) => formatTarget(target))).toEqual([
      'global',
      'ws:repo',
    ])
    await expect(root.run('recall', {}, standalone)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'targets' },
    })
    await expect(root.run('recall', { targets: ['global'] })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'targets' },
    })
    await expect(
      child.run('recall', { targets: ['ws:repo', 'global'] }, standalone),
    ).rejects.toMatchObject({ code: 'target_denied' })
    await expect(
      child.run('retain', { targets: ['ws:repo'], text: 'forbidden' }, standalone),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(executed).toHaveLength(1)
  })

  it('keeps unversioned observations readable through a child program without inventing a write reference', async () => {
    const { h } = memoryHarness({ sourceDelete: true })
    await h.seed()
    await h.access.registerManaged('child', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
    })
    const child = memoryRunner(h.arcanist, 'child')
    await child.table()
    await expect(child.run('recall', { query: 'build' })).resolves.toEqual({
      source: 'external',
      items: [{ id: 'prior', kind: 'observation', text: 'Use pnpm', actions: [] }],
    })
  })

  it('uses each active deletion contract in receiver discovery and standalone calls', async () => {
    const local = memoryHarness()
    const external = memoryHarness({ sourceDelete: true })
    const memory = { id: 'memory-1', revision: 'rev-1' }
    const scope = { scope: 'source' }
    const localRunner = memoryRunner(local.h.arcanist, 'parent')
    const externalRunner = memoryRunner(external.h.arcanist, 'parent')
    await localRunner.table()
    await externalRunner.table()
    const receiver = { target: 'global' }
    const description = { name: 'memory_delete' }
    expect(
      recordOf(recordOf(await localRunner.run('describe', description, receiver))?.parameters)
        ?.required,
    ).toEqual(['id', 'revision'])
    expect(
      recordOf(recordOf(await externalRunner.run('describe', description, receiver))?.parameters)
        ?.required,
    ).toEqual(expect.arrayContaining(['id', 'revision', 'scope']))

    const standalone = { target: 'memory', handle: 2 }
    const withTargets = { ...memory, targets: ['global'] }
    await expect(
      localRunner.run('memory_delete', { ...withTargets, ...scope }, standalone),
    ).rejects.toMatchObject({ code: 'bad_frame', data: { field: 'scope' } })
    await expect(
      externalRunner.run('memory_delete', withTargets, standalone),
    ).rejects.toMatchObject({ code: 'bad_frame', data: { field: 'scope' } })
    expect(local.executed).toEqual([])
    expect(external.executed).toEqual([])
    await expect(localRunner.run('memory_delete', memory, receiver)).resolves.toMatchObject({
      status: 'saved',
    })
    await expect(
      externalRunner.run('memory_delete', { ...memory, ...scope }, receiver),
    ).resolves.toMatchObject({ status: 'saved' })
    expect(local.executed[0]?.request).toMatchObject({ scope: 'record' })
    expect(external.executed[0]?.request).toMatchObject(scope)
  })

  it('preflights every authorized workspace before exposing memory methods and fails closed', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    mem.setPrepare(async (binding) => formatTarget(binding.target) !== 'ws:other')
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const table = await root.table()
    const token = table.tokens?.['ws:repo']
    expect(token).toBeTruthy()
    expect(table.targets?.['ws:repo']).toContain('retain')
    expect(table.targets?.['ws:other']).toBeUndefined()
    expect(mem.prepared.some(({ binding }) => formatTarget(binding.target) === 'ws:repo')).toBe(
      true,
    )
    expect(mem.prepared.some(({ binding }) => formatTarget(binding.target) === 'ws:other')).toBe(
      true,
    )
    await expect(root.run('recall', {}, { target: 'ws:other' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })

    mem.setPrepare(async () => {
      throw new Error('identity probe failed')
    })
    const failed = await root.table()
    expect(failed.targets?.['ws:repo']).toBeUndefined()
    expect(failed.targets?.['ws:other']).toBeUndefined()
    expect(failed.targets?.['global']).toContain('recall')
    await expect(
      root.run('recall', { query: 'drift' }, { handle: 7, generation: token }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })

    mem.setAvailable(() => false)
    const empty = await root.table()
    expect(empty.targets).toBeUndefined()
    expect(empty.memory).toBeUndefined()
    expect(empty.ws).not.toContain('recall')
    expect(empty.node).not.toContain('recall')
    expect(empty.global).not.toContain('recall')
  })

  it.each(['global', 'node:alpha'])(
    'keeps a saved %s receiver when its identity cache first fills',
    async (target) => {
      const mem = memoryHarness()
      const root = memoryRunner(mem.h.arcanist, 'parent')
      await root.table()
      await expect(root.run('recall', {}, { target })).resolves.toMatchObject({ source: 'local' })

      mem.setIdentity((binding) =>
        formatTarget(binding.target) === target ? 'first identity' : undefined,
      )
      await root.table()
      await expect(root.run('recall', {}, { target })).resolves.toMatchObject({ source: 'local' })
      expect(mem.executed).toHaveLength(2)
    },
  )

  it('keeps memory snapshots behind the saved result receiver activation, not ordinary results', async () => {
    const bodies = new Map([['ordinary', 'ordinary output']])
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pause = false
    const mem = memoryHarness(undefined, {
      async list() {
        throw new Error('Result listing must use the index')
      },
      async store(_agent, body) {
        bodies.set('snapshot', body)
        return {
          id: 'snapshot',
          bytes: Buffer.byteLength(body),
          lines: body.split('\n').length,
          closed: true,
          source_complete: true,
          head_dropped: false,
          partial_first_line: false,
        }
      },
      async read(_agent, id) {
        const text = bodies.get(id)
        if (text === undefined) throw new Error('No fixture body')
        if (pause && id === 'snapshot') {
          entered.resolve()
          await release.promise
        }
        const bytes = Buffer.byteLength(text)
        const lines = text.split('\n').length
        return {
          text,
          first_line: 1,
          last_line: lines,
          total_lines: lines,
          truncated: false,
          closed: true,
          facts: {
            bytes_seen: bytes,
            bytes_kept: bytes,
            total_lines: lines,
            source_complete: true,
            head_dropped: false,
            partial_first_line: false,
          },
        }
      },
    })
    const { h } = mem
    const recall = await h.call('recall', { targets: ['global', 'node:alpha'], selector: ['1'] })
    const snapshot = recall.execution?.stored?.path
    const ordinary = h.arcanist.registerProgramResult('parent', 'ordinary', {
      bytes: Buffer.byteLength('ordinary output'),
      lines: 1,
      closed: true,
    })
    if (snapshot === undefined || ordinary === undefined) throw new Error('Expected both results')

    const root = memoryRunner(h.arcanist, 'parent')
    const generation = (await root.table()).tokens?.result
    expect(generation).toBeDefined()
    const receiver = { target: 'result' }
    const listing = recordOf(await root.run('read', { path: '.' }, receiver))
    expect(listing?.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: snapshot }),
        expect.objectContaining({ id: ordinary }),
      ]),
    )
    pause = true
    const pending = root.run('read', { path: snapshot }, receiver)
    try {
      await Promise.race([entered.promise, pending])
      mem.invalidateMode()
    } finally {
      pause = false
      release.resolve()
    }
    const unavailable = { code: 'gone', data: { reason: 'result_unavailable' } }
    await expect(pending).rejects.toMatchObject(unavailable)
    await expect(root.run('read', { path: '.' }, receiver)).resolves.toMatchObject({
      results: [{ id: ordinary }],
    })
    await expect(root.run('read', { path: ordinary }, receiver)).resolves.toMatchObject({
      text: 'ordinary output',
    })

    await root.table()
    // Even a result receiver not yet used in the old cell keeps its old token.
    await expect(
      root.run('read', { path: snapshot }, { ...receiver, handle: 2, generation }),
    ).rejects.toMatchObject(unavailable)
    const fresh = await root.run('read', { path: snapshot }, { ...receiver, handle: 3 })
    expect(recordOf(fresh)?.text).toContain('build uses pnpm')
  })

  it('invalidates a saved receiver when preflight observes a different project on the same registration', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    let identity = 'project:/example/old'
    mem.setIdentity((binding) =>
      formatTarget(binding.target) === 'ws:repo' ? identity : undefined,
    )
    const root = memoryRunner(mem.h.arcanist, 'parent')
    await root.table()
    await expect(root.run('recall')).resolves.toMatchObject({ source: 'local' })

    identity = 'project:/example/new'
    await root.table()
    await expect(root.run('recall')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(mem.executed).toHaveLength(1)
    await expect(root.run('recall', {}, { handle: 2 })).resolves.toMatchObject({ source: 'local' })
  })

  it('rechecks write authority and workspace binding on each use', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    await root.table()
    await expect(root.run('recall', { query: 'build' })).resolves.toMatchObject({
      source: 'local',
    })
    await expect(root.run('retain', { text: 'note' })).resolves.toMatchObject({
      id: 'memory-1',
      status: 'saved',
    })

    mem.setWritable(() => false)
    expect(builtinNames(await root.run('tools'))).not.toContain('retain')
    expect(builtinNames(await root.run('tools'))).toContain('recall')
    await expect(root.run('describe', { name: 'retain' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'name' },
    })
    await expect(root.run('retain', { text: 'second' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
    expect(mem.executed.filter(({ request }) => request.action === 'retain')).toHaveLength(1)
    await expect(root.run('recall', { query: 'again' })).resolves.toMatchObject({
      source: 'local',
    })

    mem.h.workspaces.set('alpha', [
      { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-2' },
    ])
    await mem.h.call('ws_ls', {})
    await expect(root.run('recall', { query: 'stale' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
    await expect(root.run('tools')).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(builtinNames(await root.run('tools', {}, { handle: 5 }))).not.toContain('recall')
    await expect(root.run('describe', { name: 'recall' }, { handle: 5 })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'name' },
    })

    await root.table()
    await expect(root.run('recall', { query: 'stale-handle' })).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    await expect(root.run('recall', { query: 'fresh' }, { handle: 2 })).resolves.toMatchObject({
      source: 'local',
    })

    mem.h.workspaces.set('alpha', [])
    await mem.h.call('ws_ls', {})
    await expect(root.run('recall', { query: 'gone' }, { handle: 2 })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
  })

  it('preserves the MemoryPort receiver when preflighting workspaces', async () => {
    class ReceiverPort implements MemoryPort {
      readonly seen: string[] = []
      canWrite(): boolean {
        return true
      }
      capture(): () => void {
        return () => {}
      }
      available(): boolean {
        return true
      }
      async prepare(binding: MemoryBinding): Promise<boolean> {
        this.seen.push(formatTarget(binding.target))
        return true
      }
      async execute(): Promise<MemoryResult> {
        return { source: 'local' }
      }
    }
    const port = new ReceiverPort()
    const h = createHarness(undefined, port)
    await h.seed()
    const root = memoryRunner(h.arcanist, 'parent')
    const table = await root.table()
    expect(table.targets?.['ws:repo']).toContain('recall')
    expect(port.seen).toContain('ws:repo')
  })

  it('bounds concurrent workspace preflight', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    mem.h.workspaces.set(
      'alpha',
      Array.from({ length: 10 }, (_, index) => ({
        name: `w${index}`,
        path: `/roots/alpha/w${index}`,
        registration: `reg-w${index}`,
      })),
    )
    mem.h.workspaces.set('beta', [])
    await mem.h.call('ws_ls', {})
    const hold = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    let active = 0
    let max = 0
    let started = 0
    mem.setPrepare(async (_binding, _agentId, signal) => {
      active += 1
      started += 1
      max = Math.max(max, active)
      if (started >= MEMORY_PREFLIGHT_CONCURRENCY) reached.resolve()
      await hold.promise
      active -= 1
      return !signal.aborted
    })
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const pending = root.table()
    await reached.promise
    expect(started).toBe(MEMORY_PREFLIGHT_CONCURRENCY)
    expect(max).toBe(MEMORY_PREFLIGHT_CONCURRENCY)
    hold.resolve()
    const table = await pending
    expect(started).toBe(10)
    expect(max).toBe(MEMORY_PREFLIGHT_CONCURRENCY)
    expect(Object.keys(table.targets ?? {})).toEqual(
      expect.arrayContaining(Array.from({ length: 10 }, (_, index) => `ws:w${index}`)),
    )
  })

  it('uses one shared deadline for workspace preflight', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    mem.h.workspaces.set('alpha', [
      { name: 'one', path: '/roots/alpha/one', registration: 'r1' },
      { name: 'two', path: '/roots/alpha/two', registration: 'r2' },
    ])
    await mem.h.call('ws_ls', {})
    let started = 0
    mem.setPrepare((_binding, _agentId, signal) => {
      started += 1
      const result = Promise.withResolvers<boolean>()
      if (signal.aborted) result.resolve(false)
      else signal.addEventListener('abort', () => result.resolve(false), { once: true })
      return result.promise
    })
    vi.useFakeTimers()
    try {
      const root = memoryRunner(mem.h.arcanist, 'parent')
      const pending = root.table()
      await vi.advanceTimersByTimeAsync(MEMORY_PREFLIGHT_DEADLINE_MS)
      const table = await pending
      expect(started).toBe(3)
      expect(table.targets?.['ws:one']).toBeUndefined()
      expect(table.targets?.['ws:two']).toBeUndefined()
      expect(table.targets?.['ws:other']).toBeUndefined()
      expect(table.targets?.['global']).toContain('recall')
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates only the prepared route per call without rescanning the catalog', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    await root.table()
    const spy = vi.spyOn(mem.h.arcanist, 'memoryTargets')
    try {
      await expect(root.run('recall', { query: 'x' })).resolves.toMatchObject({
        source: 'local',
      })
      expect(builtinNames(await root.run('tools'))).toContain('recall')
      await expect(root.run('describe', { name: 'recall' })).resolves.toMatchObject({
        name: 'recall',
      })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('distinguishes a lost memory route from an initially unbound workspace', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const generation = (await root.table()).tokens?.['ws:repo']
    expect(generation).toBeTruthy()
    mem.setPrepare(async () => false)
    await root.table()
    await expect(
      root.run('retain', { text: 'lost route' }, { handle: 7, generation }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    await expect(
      root.run('retain', { text: 'no route' }, { handle: 8, generation: '' }),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
    expect(mem.executed).toEqual([])
  })

  it('binds receiver generation at creation and rejects stale unseen handles after claim change or rebind', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const first = await root.table()
    const oldToken = first.tokens?.['ws:repo']
    expect(oldToken).toBeTruthy()

    mem.invalidateMode()
    const next = await root.table()
    const newToken = next.tokens?.['ws:repo']
    expect(newToken).toBeTruthy()
    expect(newToken).not.toBe(oldToken)

    await expect(
      root.run('recall', { query: 'old' }, { handle: 10, generation: oldToken }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(mem.executed).toHaveLength(0)
    await expect(
      root.run('fs.readFile', { path: 'a.txt' }, { handle: 10, generation: oldToken }),
    ).resolves.toBe('hello')
    await expect(root.run('recall', { query: 'new' }, { handle: 11 })).resolves.toMatchObject({
      source: 'local',
    })

    mem.h.workspaces.set('alpha', [
      { name: 'repo', path: '/roots/alpha/repo', registration: 'reg-alpha-2' },
    ])
    await mem.h.call('ws_ls', {})
    const rebound = await root.table()
    const reboundToken = rebound.tokens?.['ws:repo']
    expect(reboundToken).toBeTruthy()
    expect(reboundToken).not.toBe(newToken)
    const executed = mem.executed.length
    await expect(
      root.run('recall', { query: 'rebound' }, { handle: 12, generation: newToken }),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(mem.executed).toHaveLength(executed)
    await expect(
      root.run('fs.readFile', { path: 'a.txt' }, { handle: 12, generation: newToken }),
    ).resolves.toBe('hello')
    await expect(root.run('recall', { query: 'fresh' }, { handle: 13 })).resolves.toMatchObject({
      source: 'local',
    })
  })

  it('fences an original grant through preparation and invocation', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const stale = memoryRunner(mem.h.arcanist, 'parent')
    await stale.table()
    const rejected = await stale.table(() => {
      throw new CoreError('target_denied', 'No active memory grant.')
    })
    expect(rejected.targets).toBeUndefined()
    expect(rejected.tokens).toBeUndefined()
    await expect(stale.run('recall', { query: 'stale' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'method' },
    })
    expect(mem.executed).toHaveLength(0)
    await expect(stale.run('fs.readFile', { path: 'a.txt' })).resolves.toBe('hello')

    const live = memoryRunner(mem.h.arcanist, 'parent')
    let active = true
    const grant = () => {
      if (!active) throw new CoreError('target_denied', 'No active memory grant.')
    }
    const table = await live.table(grant)
    expect(table.targets?.['ws:repo']).toContain('recall')
    active = false
    await expect(live.run('recall', { query: 'revoked' })).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(mem.executed).toHaveLength(0)
    await expect(live.run('fs.readFile', { path: 'a.txt' })).resolves.toBe('hello')
  })

  it('revalidates tools discovery after asynchronous catalog work', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    await root.table()
    expect(builtinNames(await root.run('tools'))).toContain('recall')
    const gate = mem.h.holdMcp()
    const pending = root.run('tools')
    await gate.entered
    mem.invalidateMode()
    gate.open()
    const names = builtinNames(await pending)
    expect(names).not.toContain('recall')
    expect(names).not.toContain('retain')
    expect(names).toContain('fs.readFile')
  })

  it('invalidates remembered receivers on mode change without affecting non-memory calls', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    await root.table()
    await expect(root.run('recall', { query: 'before' })).resolves.toMatchObject({
      source: 'local',
    })
    await expect(root.run('fs.readFile', { path: 'a.txt' }, { handle: 2 })).resolves.toBe('hello')
    const before = mem.executed.length

    mem.invalidateMode()
    await expect(root.run('recall', { query: 'after' })).rejects.toMatchObject({
      code: 'target_denied',
      data: { reason: 'memory_mode_changed' },
    })
    expect(mem.executed).toHaveLength(before)
    expect(builtinNames(await root.run('tools'))).not.toContain('recall')
    await expect(root.run('describe', { name: 'recall' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'name' },
    })
    await expect(root.run('fs.readFile', { path: 'a.txt' })).resolves.toBe('hello')
    await expect(root.run('recall', { query: 'handle2' }, { handle: 2 })).rejects.toMatchObject({
      code: 'target_denied',
      data: { reason: 'memory_mode_changed' },
    })

    await root.table()
    await expect(root.run('recall', { query: 'old-after-table' })).rejects.toMatchObject({
      code: 'target_denied',
      data: { reason: 'memory_mode_changed' },
    })
    await expect(root.run('recall', { query: 'fresh' }, { handle: 3 })).resolves.toMatchObject({
      source: 'local',
    })
  })

  it('returns structured MemoryResult in Code Mode and rejects redirecting business input', async () => {
    const mem = memoryHarness()
    await mem.h.seed()
    const root = memoryRunner(mem.h.arcanist, 'parent')
    const recalled = await root.run('recall', { query: 'pnpm', limit: 5 })
    expect(recalled).toMatchObject({
      source: 'local',
      items: [{ id: 'memory-1', revision: 'rev-1', text: 'build uses pnpm' }],
    })
    expect(mem.executed.at(-1)).toMatchObject({
      agentId: 'parent',
      binding: {
        target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
        nodeId: 'alpha-id',
        root: '/roots/alpha/repo',
        registration: 'reg-alpha-1',
      },
      request: { action: 'recall', query: 'pnpm', limit: 5 },
    })

    await expect(root.run('recall', { target: 'ws:other' })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'target' },
    })
    await expect(root.run('recall', { selector: ['1'] })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'selector' },
    })
    await expect(root.run('recall', { automatic: true })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { field: 'automatic' },
    })
    await expect(root.run('retain', { text: 'note' })).resolves.toMatchObject({
      id: 'memory-1',
      revision: 'rev-1',
      status: 'saved',
    })
    await expect(root.run('recall', { limit: 101 })).resolves.toMatchObject({ source: 'local' })
    expect(mem.executed.at(-1)).toMatchObject({ request: { action: 'recall', limit: 101 } })
    const text = '\u754c'.repeat(21_846)
    await expect(root.run('retain', { text })).resolves.toMatchObject({ status: 'saved' })
    expect(mem.executed.at(-1)).toMatchObject({ request: { action: 'retain', text } })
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
