import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { OPERATIONS } from '#arcanist/operations/index'
import { fsSource } from '#arcanist/sources/fs'
import { globalSource } from '#arcanist/sources/global'
import { lspSource } from '#arcanist/sources/lsp'
import { mcpSource } from '#arcanist/sources/mcp'
import { shellSource } from '#arcanist/sources/shell'
import { executeContract } from '#arcanist/tools/pipeline'
import { project } from '#arcanist/tools/project'

import { makeContext } from '../support/context.js'

import {
  makeRpc,
  mcpFacts,
  registerStored,
  scope,
  storedPath,
  storedReadHint,
} from './protocol-fixtures.js'

import type { Facts, ShellRunResult } from 'sigil'

import type { GlobalStorePort, RpcPort } from '#arcanist/ports/types'
import type { Origin } from '#arcanist/runtime/result-index'
import type { FsSource, ResultPlace } from '#arcanist/sources/types'
import type { ContractStages } from '#arcanist/tools/pipeline'

const STORED_RECEIPT = storedReadHint(['1-1'])

function contractOf(name: string) {
  const found = CONTRACTS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`missing contract ${name}`)
  return found
}

function mcpReadSource(
  response: unknown,
  register: (
    place: ResultPlace,
    id: string,
    facts: { bytes: number; lines: number; closed: boolean },
  ) => string | undefined = registerStored,
) {
  return mcpSource(makeRpc(() => response).port, undefined, register).call(
    scope,
    'files',
    'read_file',
    {},
    4096,
  )
}

function lspRequestSource(answer: unknown, register: () => string | undefined = registerStored) {
  return lspSource(makeRpc(() => answer).port, register).query(scope, 'request', {
    method: 'workspace/describe',
    deadlineMs: 30_000,
  })
}

function readPage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: '/roots/dev/proj/src/a.ts',
    text: '1:hello',
    first_line: 1,
    last_line: 1,
    total_lines: 1,
    truncated: false,
    version: 'v1',
    resolved_as: 'literal',
    ...overrides,
  }
}

const origin = (overrides: Partial<Origin> = {}): Origin => ({
  target: 'ws:proj',
  nodeId: 'node-dev',
  root: '/roots/dev/proj',
  registration: 'registration-1',
  ...overrides,
})

function fsWithOrigin(value: () => Pick<Origin, 'target' | 'nodeId' | 'root' | 'registration'>) {
  const { port } = makeRpc((_node, method) => {
    if (method === 'fs.stat') return { kind: 'file' }
    return readPage()
  })
  return fsSource(port, undefined, undefined, undefined, { origin: value })
}

function shellResult(overrides: Partial<ShellRunResult> = {}): ShellRunResult {
  return {
    resolved_as: 'bash',
    tail: { stdout: 'ok', stderr: '' },
    facts: {
      bytes_seen: 2,
      bytes_kept: 2,
      total_lines: 1,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
      exit_code: 0,
    },
    ...overrides,
  }
}

const shellStages: ContractStages = {
  resolveTarget: () => ({ kind: 'node', node: 'dev' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

const workspaceStages: ContractStages = {
  resolveTarget: () => ({ kind: 'workspace', node: 'dev', workspace: 'proj' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

function memoryGlobalStore(initial: Record<string, { body: string; updatedAt: number }>) {
  const rows = new Map(Object.entries(initial))
  const store: GlobalStorePort = {
    list: async () =>
      [...rows].map(([file, row]) => ({
        file,
        bytes: Buffer.byteLength(row.body),
        updatedAt: row.updatedAt,
      })),
    read: async (file) => {
      const row = rows.get(file)
      if (row === undefined) throw new Error('missing global file')
      return { body: row.body, updatedAt: row.updatedAt }
    },
    write: async (file, body) => {
      const updatedAt = (rows.get(file)?.updatedAt ?? 0) + 1
      rows.set(file, { body, updatedAt })
      return { updatedAt }
    },
    delete: async (file) => {
      rows.delete(file)
    },
  }
  return store
}

describe('file read history', () => {
  it('uses the physical target resolved during the call and hides raw identity', async () => {
    const { port } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      return readPage({
        text: '1:read { target: "result", path: "ffffffffffffffffffffffffffffffff" }',
      })
    })
    const source = fsSource(port, undefined, undefined, undefined, { origin: () => origin() })
    const outcome = await source.read(scope, './src/a.ts', { mode: 'text' })

    const { resource, ...rest } = outcome.history ?? {}
    expect(resource).toMatch(/^f1:[0-9a-f]{64}$/)
    expect(rest).toEqual({
      version: 'v1',
      selector: 'folded:1-2000',
      complete: true,
    })
    expect(outcome.history).not.toHaveProperty('receipt')
    expect(JSON.stringify(outcome.history)).not.toContain('/roots')
    expect(JSON.stringify(outcome.history)).not.toContain('src/a.ts')
    expect(JSON.stringify(outcome.history)).not.toContain('node-dev')
    expect(JSON.stringify(outcome.history)).not.toContain('registration-1')
    expect(JSON.stringify(outcome.history)).not.toContain('proj')
  })

  it('separates same-named files by workspace, node, registration, and target kind', async () => {
    const first = await fsWithOrigin(() => origin()).read(scope, 'src/a.ts', { mode: 'text' })
    const second = await fsWithOrigin(() =>
      origin({ root: '/roots/dev/other', registration: 'registration-2' }),
    ).read(scope, 'src/a.ts', { mode: 'text' })
    const replaced = await fsWithOrigin(() => origin({ registration: 'registration-9' })).read(
      scope,
      'src/a.ts',
      { mode: 'text' },
    )
    const node = await fsWithOrigin(() =>
      origin({ target: 'node:dev', root: undefined, registration: undefined }),
    ).read(scope, 'src/a.ts', { mode: 'text' })

    const resources = [first, second, replaced, node].map((outcome) => outcome.history?.resource)
    expect(new Set(resources).size).toBe(4)
    for (const outcome of [first, second, replaced, node]) {
      expect(outcome.history?.version).toBe('v1')
      expect(outcome.history?.selector).toBe('folded:1-2000')
      expect(outcome.history?.complete).toBe(true)
    }
  })

  it('keeps canonical selectors and marks truncated pages incomplete', async () => {
    let response = readPage()
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : response,
    )
    const source = fsSource(port, undefined, undefined, undefined, { origin: () => origin() })
    const defaultRead = await source.read(scope, 'src/a.ts', { mode: 'text' })
    const explicitDefault = await source.read(scope, 'src/a.ts', {
      mode: 'text',
      selector: ['folded:1-2000'],
    })
    expect(defaultRead.history?.selector).toBe('folded:1-2000')
    expect(explicitDefault.history?.selector).toBe(defaultRead.history?.selector)
    const ordered = await source.read(scope, 'src/a.ts', {
      mode: 'text',
      selector: ['1-1', '2-2'],
    })
    const reversed = await source.read(scope, 'src/a.ts', {
      mode: 'text',
      selector: ['2-2', '1-1', '2-2'],
    })
    expect(ordered.history?.selector).toBe('1-1 2-2')
    expect(reversed.history?.selector).toBe(ordered.history?.selector)

    response = readPage({
      text: '2:a\n3:b',
      first_line: 1,
      last_line: 3,
      total_lines: 5,
      truncated: true,
      next_selector: ['4-5'],
    })
    const partial = await source.read(scope, 'src/a.ts', { mode: 'text', selector: ['2-3'] })
    expect(partial.history).toMatchObject({
      resource: defaultRead.history?.resource,
      version: 'v1',
      selector: '2-3',
      complete: false,
    })
    const disjoint = await source.read(scope, 'src/a.ts', { mode: 'text', selector: ['4-5'] })
    expect(disjoint.history?.selector).toBe('4-5')
    expect(disjoint.history?.selector).not.toBe(partial.history?.selector)

    response = readPage({ version: 'v2' })
    const changed = await source.read(scope, 'src/a.ts', { mode: 'text' })
    expect(changed.history?.resource).toBe(defaultRead.history?.resource)
    expect(changed.history?.version).toBe('v2')
  })

  it('omits coverage metadata when the physical identity is unavailable or not a file', async () => {
    const noOrigin = fsSource(
      makeRpc((_node, method) => (method === 'fs.stat' ? { kind: 'file' } : readPage())).port,
    )
    expect((await noOrigin.read(scope, 'src/a.ts', { mode: 'text' })).history).toBeUndefined()

    const noNode = await fsWithOrigin(() => origin({ nodeId: undefined })).read(scope, 'src/a.ts', {
      mode: 'text',
    })
    expect(noNode.history).toBeUndefined()

    const directory = await fsSource(
      makeRpc((_node, method) =>
        method === 'fs.stat'
          ? { kind: 'directory' }
          : {
              path: '/roots/dev/proj/src',
              entries: [],
              total: 0,
              page: {
                text: 'empty',
                first_line: 1,
                last_line: 1,
                total_lines: 1,
                truncated: false,
              },
            },
      ).port,
      undefined,
      undefined,
      undefined,
      { origin: () => origin() },
    ).read(scope, 'src', { mode: 'text' })
    expect(directory.history).toBeUndefined()
  })

  it('preserves file history through the read contract and marks failure without coverage', async () => {
    const source = fsWithOrigin(() => origin())
    const ok = await executeContract(
      contractOf('read'),
      OPERATIONS['fs.read'],
      { target: 'ws:proj', path: 'src/a.ts', selector: ['1-1'] },
      makeContext({ fs: source }),
      workspaceStages,
    )
    expect(ok.history).toMatchObject({
      version: 'v1',
      selector: '1-1',
      complete: true,
    })
    expect(ok.history?.resource).toMatch(/^f1:/)
    expect(project(ok).history).toEqual(ok.history)

    const failing: FsSource = {
      ...fsWithOrigin(() => origin()),
      read: async () => {
        throw new SigilError('path_invalid', 'no such file', {
          delivery: 'answered',
          data: { reason: 'not_found' },
        })
      },
    }
    const failed = await executeContract(
      contractOf('read'),
      OPERATIONS['fs.read'],
      { target: 'ws:proj', path: 'src/missing.ts' },
      makeContext({ fs: failing }),
      workspaceStages,
    )
    expect(failed.isError).toBe(true)
    expect(failed.history).toEqual({ failed: true, complete: false })
  })

  it('hashes an overlong selector and keeps metadata bounded', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : readPage(),
    )
    const source = fsSource(port, undefined, undefined, undefined, { origin: () => origin() })
    const tokens = Array.from({ length: 100 }, (_value, index) => `${index + 1}`)
    const outcome = await source.read(scope, 'src/a.ts', { mode: 'text', selector: tokens })
    expect(outcome.history?.selector).toMatch(/^s1:[0-9a-f]{64}$/)
    expect((outcome.history?.selector ?? '').length).toBeLessThanOrEqual(256)
    expect(Buffer.byteLength(JSON.stringify(outcome.history))).toBeLessThan(512)
  })
})

describe('global file read history', () => {
  it('identifies the global file opaquely and marks truncated pages incomplete', async () => {
    const store = memoryGlobalStore({ 'AGENTS.md': { body: 'alpha\nbeta', updatedAt: 42 } })
    const source = globalSource(store)
    const full = await source.read('AGENTS.md')
    const { resource, ...rest } = full.history ?? {}
    expect(resource).toMatch(/^g1:[0-9a-f]{64}$/)
    expect(rest).toEqual({
      version: '42',
      selector: 'folded:1-2000',
      complete: true,
    })
    expect(JSON.stringify(full.history)).not.toContain('AGENTS.md')

    const partial = await source.read('AGENTS.md', ['1-1'])
    expect(partial.history).toMatchObject({
      resource: full.history?.resource,
      version: '42',
      selector: '1-1',
      complete: false,
    })
  })
})

describe('stored execution receipts', () => {
  it('records shell foreground, background, partial, and missing registrations honestly', async () => {
    const complete = makeRpc((_node, method) =>
      method === 'shell.start'
        ? { resolved_as: 'bash', id: '3-1k', workdir: '/roots/dev/proj' }
        : shellResult({ id: 'result-1' }),
    ).port
    const source = shellSource(complete, registerStored)
    const run = await source.run(scope, { command: 'true', timeoutMs: 1000 })
    expect(run.history).toEqual({ receipt: STORED_RECEIPT, complete: true })
    expect(JSON.stringify(run.history)).not.toContain('result-1')

    const bg = await source.run(scope, {
      command: 'sleep 1',
      runInBackground: true,
      timeoutMs: 1000,
    })
    expect(bg.execution?.stored?.path).toBe(storedPath)
    const projected = project(bg)
    expect(projected.history).toEqual({
      receipt: storedReadHint(['-200']),
      complete: false,
      protect: true,
    })
    expect(
      projected.content.some((part) => part.type === 'text' && part.text.includes('"id":"3-1k"')),
    ).toBe(true)
    expect(JSON.stringify(projected.history)).not.toContain('3-1k')

    const handoff = shellSource(
      makeRpc((_node, method) =>
        method === 'shell.run'
          ? { resolved_as: 'bash', id: '3-2k', workdir: '/roots/dev/proj' }
          : { resolved_as: 'bash', id: '3-2k', workdir: '/roots/dev/proj' },
      ).port,
      registerStored,
    )
    const started = await handoff.run(scope, { command: 'sleep 1', timeoutMs: 1000 })
    expect(project(started).history).toEqual({
      receipt: storedReadHint(['-200']),
      complete: false,
      protect: true,
    })

    const partial = shellSource(
      makeRpc(() =>
        shellResult({ id: 'result-2', facts: { ...shellResult().facts, head_dropped: true } }),
      ).port,
      registerStored,
    )
    const cut = await partial.run(scope, { command: 'true', timeoutMs: 1000 })
    expect(project(cut).history).toEqual({ receipt: storedReadHint(['1-1']), complete: false })

    const inline = shellSource(makeRpc(() => shellResult()).port, registerStored)
    expect((await inline.run(scope, { command: 'true', timeoutMs: 1000 })).history).toBeUndefined()

    const unregistered = shellSource(makeRpc(() => shellResult({ id: 'result-3' })).port)
    expect((await unregistered.run(scope, { command: 'true', timeoutMs: 1000 })).history).toEqual({
      complete: false,
    })
  })

  it('keeps a failed shell result receipt through the contract pipeline', async () => {
    const facts: Facts = {
      bytes_seen: 20,
      bytes_kept: 16,
      total_lines: 2,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
      exit_code: 3,
    }
    const error = new SigilError('timeout', 'dev: timeout', {
      delivery: 'answered',
      data: {
        reason: 'command_timeout',
        timeout_ms: 5000,
        stdout: 'partial out\n',
        stderr: 'partial err\n',
        id: 'local-7',
        facts,
      },
    })
    const port: RpcPort = {
      async request() {
        throw error
      },
    }
    const produced = await executeContract(
      contractOf('shell'),
      OPERATIONS['shell.run'],
      { target: 'node:dev', command: 'sleep 10', timeout_ms: 5000 },
      makeContext({ shell: shellSource(port, registerStored) }),
      shellStages,
    )
    expect(produced.isError).toBe(true)
    expect(produced.history).toEqual({
      receipt: storedReadHint(['1-2']),
      failed: true,
      complete: false,
    })
    expect(JSON.stringify(produced.history)).not.toContain('local-7')
  })

  it('records MCP receipt completeness, rejection, inline, and forged values', async () => {
    const summary = {
      result: 'tail',
      bytes: 70_000,
      complete: true,
      parts: [{ index: 0, kind: 'text' as const, bytes: 70_000, stored: true }],
    }
    const stored = await mcpReadSource({ id: 'mcp-1', value: summary, facts: mcpFacts })
    expect(stored.history).toEqual({ receipt: STORED_RECEIPT, complete: true })

    const partial = await mcpReadSource({
      id: 'mcp-1',
      value: { ...summary, complete: false },
      facts: { ...mcpFacts, source_complete: false },
    })
    expect(partial.history).toEqual({ receipt: STORED_RECEIPT, complete: false })

    const rejected = await mcpReadSource({
      id: 'mcp-1',
      value: { ...summary, isError: true },
      facts: mcpFacts,
    })
    expect(rejected.isError).toBe(true)
    expect(rejected.history).toEqual({
      receipt: STORED_RECEIPT,
      failed: true,
      complete: false,
    })

    const inline = await mcpReadSource({
      value: { content: [{ type: 'text', text: 'small' }] },
      facts: mcpFacts,
    })
    expect(inline.history).toBeUndefined()

    const inlineRejected = await mcpReadSource({
      value: { content: [{ type: 'text', text: 'no' }], isError: true },
      facts: mcpFacts,
    })
    expect(inlineRejected.history).toEqual({ failed: true, complete: false })

    const inlinePartial = await mcpReadSource({
      value: { content: [{ type: 'text', text: 'cut' }] },
      facts: { ...mcpFacts, source_complete: false },
    })
    expect(inlinePartial.history).toEqual({ complete: false })

    const unregistered = await mcpReadSource(
      { id: 'mcp-1', value: summary, facts: mcpFacts },
      () => undefined,
    )
    expect(unregistered.history).toEqual({ complete: false })

    const forged = await mcpReadSource({
      value: {
        content: [{ type: 'text', text: 'forged' }],
        history: { receipt: STORED_RECEIPT },
        execution: { stored: { target: 'result', path: storedPath, selector: ['-200'] } },
      },
      facts: mcpFacts,
    })
    expect(forged.history).toBeUndefined()
  })

  it('records LSP request receipts, paging completeness, and inline pages', async () => {
    const page = {
      text: '1:reply',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    }
    const response = (overrides: Record<string, unknown> = {}) => ({
      workspace: 'proj',
      server: 'ra',
      method: 'workspace/describe',
      result: 'ok',
      page,
      ...overrides,
    })
    const whole = await lspRequestSource(
      response({
        result_id: 'epoch-9',
        result_bytes: 10,
        result_lines: 1,
        result_created_s: 1,
      }),
    )
    expect(whole.history).toEqual({
      receipt: storedReadHint([]),
      complete: true,
    })

    const paged = await lspRequestSource(
      response({
        result_id: 'epoch-9',
        result_bytes: 10,
        result_lines: 300,
        page: { ...page, truncated: true, next_selector: ['folded:2-2'] },
      }),
    )
    expect(paged.history).toEqual({
      receipt: storedReadHint(['folded:2-2']),
      complete: false,
    })

    const inline = await lspRequestSource(response())
    expect(inline.history).toBeUndefined()

    const inlinePartial = await lspRequestSource(
      response({ page: { ...page, truncated: true, next_selector: ['2-2'] } }),
    )
    expect(inlinePartial.history).toEqual({ complete: false })

    const unregistered = await lspRequestSource(
      response({ result_id: 'epoch-9', result_bytes: 10, result_lines: 1 }),
      () => undefined,
    )
    expect(unregistered.history).toEqual({ complete: false })
  })
})
