import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { ProgramBudget } from '#arcanist/runtime/budget'

import {
  failureOf,
  hostMcpOf,
  hostOverflow,
  hostProvider,
  makeAccess,
  makeHarness,
  readPage,
  resultFacts,
  shellResult,
  storedPath,
  storedShell,
} from './result-index-fixture.js'

import type { HostResultPort } from '#arcanist/ports/types'

describe('the runtime result index', () => {
  it('lists only this agent’s visible index entries with paging and never contacts a provider', async () => {
    const harness = makeHarness()
    await harness.access.registerManaged('child', { permissions: { deny: [] } })
    const first = await storedShell(harness, 'node:alpha', 'list-1')
    const second = await storedShell(harness, 'node:alpha', 'list-2')
    const child = await storedShell(harness, 'node:beta', 'list-child', 'child')

    harness.rpcCalls.length = 0
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(harness.rpcCalls).toEqual([])
    expect(listed.value).toMatchObject({ total: 2 })
    expect(listed.text).toContain(first.path)
    expect(listed.text).toContain(second.path)
    expect(listed.text).not.toContain(child.path)

    const paged = await harness.call('read', {
      target: 'result',
      path: '.',
      selector: ['1-3'],
    })
    expect(paged.value).toMatchObject({
      total: 2,
      page: { last_line: 3, total_lines: 4, truncated: true },
    })
    expect(paged.text).toContain('next: read { target: "result", path: ".", selector: ["4-4"] }')
    expect(harness.rpcCalls).toEqual([])

    const rest = await harness.call('read', {
      target: 'result',
      path: '.',
      selector: ['4-4'],
    })
    expect(rest.value).toMatchObject({ total: 2 })
    expect(rest.text).not.toContain('next:')
    expect(harness.rpcCalls).toEqual([])
  })

  it('keeps identical provider-local ids distinct across two nodes and the host store', async () => {
    const hostRead = vi.fn<HostResultPort['read']>(async () => readPage('1:host-page'))
    const harness = makeHarness({
      hostResults: hostProvider(hostRead),
      hostMcp: hostMcpOf(async () => hostOverflow('shared-local')),
    })
    const alpha = await storedShell(harness, 'node:alpha', 'shared-local')
    const beta = await storedShell(harness, 'node:beta', 'shared-local')
    const host = await harness.call('mcp_tool_call', {
      target: 'global',
      server: 'host',
      tool: 'big',
      arguments: {},
      timeout_ms: 5_000,
    })
    const hostPath = storedPath(host)
    expect(new Set([alpha.path, beta.path, hostPath]).size).toBe(3)

    harness.routes['result.read'] = () => readPage('1:alpha-page')
    harness.rpcCalls.length = 0
    const alphaPage = await harness.call('read', { target: 'result', path: alpha.path })
    const alphaCall = harness.rpcCalls.at(-1)
    expect(alphaCall).toMatchObject({
      node: 'alpha',
      method: 'result.read',
      params: { id: 'shared-local' },
    })
    expect(alphaPage.text).toContain('1:alpha-page')

    harness.routes['result.read'] = () => readPage('1:beta-page')
    const betaPage = await harness.call('read', { target: 'result', path: beta.path })
    const betaCall = harness.rpcCalls.at(-1)
    expect(betaCall).toMatchObject({
      node: 'beta',
      method: 'result.read',
      params: { id: 'shared-local' },
    })
    expect(betaPage.text).toContain('1:beta-page')

    const hostPage = await harness.call('read', { target: 'result', path: hostPath })
    const hostCall = hostRead.mock.calls[0]
    if (hostCall === undefined) throw new Error('the host provider was not asked')
    expect(hostCall[0]).toBe('parent')
    expect(hostCall[1]).toBe('shared-local')
    expect(hostCall[2].selector).toBeUndefined()
    expect(hostPage.text).toContain('1:host-page')
  })

  it('isolates parent and child entries in both directions', async () => {
    const access = makeAccess()
    await access.registerManaged('child', { permissions: { deny: [] } })
    const harness = makeHarness({ access })
    const parent = await storedShell(harness, 'node:alpha', 'parent-result')
    const child = await storedShell(harness, 'node:beta', 'child-result', 'child')
    harness.rpcCalls.length = 0

    const childList = await harness.call('read', { target: 'result', path: '.' }, 'child')
    expect(childList.value).toMatchObject({ total: 1 })
    expect(childList.text).toContain(child.path)
    expect(childList.text).not.toContain(parent.path)

    const parentList = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(parentList.value).toMatchObject({ total: 1 })
    expect(parentList.text).toContain(parent.path)
    expect(parentList.text).not.toContain(child.path)

    const deniedChild = await harness.call('read', { target: 'result', path: parent.path }, 'child')
    expect(failureOf(deniedChild)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    const deniedParent = await harness.call(
      'read',
      { target: 'result', path: child.path },
      'parent',
    )
    expect(failureOf(deniedParent)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(harness.rpcCalls).toEqual([])
  })

  it('keeps results visible to their owner after source grants fade, while fencing workspace and node identity', async () => {
    const harness = makeHarness()
    await harness.listWorkspaces()
    const result = await storedShell(harness, 'ws:repo-a', 'bound-workspace')
    harness.routes['result.read'] = () => readPage('1:bound-page')

    const readable = await harness.call('read', { target: 'result', path: result.path })
    expect(readable.text).toContain('1:bound-page')
    const initialCall = harness.rpcCalls.at(-1)
    expect(initialCall).toMatchObject({
      node: 'alpha',
      method: 'result.read',
      params: { id: 'bound-workspace', workspace: 'repo-a' },
    })
    expect(initialCall?.options).toMatchObject({
      binding: { node_id: 'alpha-id', workspace: 'repo-a', registration: 'reg-alpha-1' },
    })

    await harness.access.registerManaged('parent', {
      permissions: { deny: [{ kind: 'workspace', workspace: 'repo-a' }] },
    })
    await harness.call('set_default_target', { target: 'node:beta' })
    harness.rpcCalls.length = 0
    const revoked = await harness.call('read', { target: 'result', path: result.path })
    expect(revoked.text).toContain('1:bound-page')
    expect(harness.rpcCalls).toHaveLength(1)
    const listedAfterRevocation = await harness.call('read', { target: 'result', path: '.' })
    expect(listedAfterRevocation.value).toMatchObject({ total: 1 })
    expect(listedAfterRevocation.text).toContain(result.path)
    await harness.access.registerManaged('parent', { permissions: { deny: [] } })

    harness.workspaces.set('alpha', [
      { name: 'repo-a', path: '/roots/alpha/other', registration: 'reg-alpha-1' },
    ])
    await harness.listWorkspaces()
    harness.rpcCalls.length = 0
    const substituted = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(substituted)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(harness.rpcCalls).toEqual([])

    harness.workspaces.set('alpha', [
      { name: 'repo-a', path: '/roots/alpha/repo-a', registration: 'reg-alpha-2' },
    ])
    await harness.listWorkspaces()
    const reopened = await harness.call('read', { target: 'result', path: result.path })
    expect(reopened.text).toContain('1:bound-page')
    expect(harness.rpcCalls.at(-1)?.options).toMatchObject({
      binding: { node_id: 'alpha-id', workspace: 'repo-a', registration: 'reg-alpha-2' },
    })

    harness.nodes.set('alpha', { online: false, nodeId: 'alpha-id' })
    harness.routes['result.read'] = () => {
      throw new SigilError('node_offline', 'alpha link closed')
    }
    const offline = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(offline)).toMatchObject({ code: 'node_offline' })
    harness.routes['result.read'] = () => readPage('1:after-reconnect')
    harness.nodes.set('alpha', { online: true, nodeId: 'alpha-id' })
    const reconnected = await harness.call('read', { target: 'result', path: result.path })
    expect(reconnected.text).toContain('1:after-reconnect')

    harness.nodes.set('alpha', { online: true, nodeId: 'alpha-replaced' })
    harness.rpcCalls.length = 0
    const replaced = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(replaced)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(harness.rpcCalls).toEqual([])

    harness.nodes.set('alpha', { online: true, nodeId: 'alpha-id' })
    harness.routes['result.read'] = () => readPage('1:restored')
    const restored = await harness.call('read', { target: 'result', path: result.path })
    expect(restored.text).toContain('1:restored')
  })

  it('persists only ResultFacts fields when trusted registration carries extra facts', () => {
    const harness = makeHarness()
    const now = harness.clock.now()
    const facts = {
      bytes: 12,
      lines: 3,
      closed: true,
      createdMs: now,
      source_complete: false,
      head_dropped: true,
      incomplete_reason: 'ceiling',
    }
    const path = harness.arcanist.registerProgramResult('parent', 'program-local', facts)
    expect(path).toMatch(/^[0-9a-f]{32}$/u)
    const [entry] = harness.index.load('parent')
    expect(entry).toMatchObject({
      target: 'global',
      path,
      localId: 'program-local',
      createdMs: now,
      touchedMs: now,
      bytes: 12,
      lines: 3,
      closed: true,
    })
    expect(entry).not.toHaveProperty('source_complete')
    expect(entry).not.toHaveProperty('head_dropped')
    expect(entry).not.toHaveProperty('incomplete_reason')
  })

  it('reads one program result on its original route after the source grant is withdrawn', async () => {
    const harness = makeHarness()
    const result = await storedShell(harness, 'node:alpha', 'program-owned')
    harness.routes['result.read'] = () => readPage('1:program-page')
    await harness.access.registerManaged('parent', {
      permissions: { deny: [{ kind: 'node', node: 'alpha' }] },
    })
    const budget = new ProgramBudget({
      maxCalls: 8,
      maxBytes: 4096,
      perAgent: 4,
      perNode: 1,
      perService: 4,
    })
    try {
      const read = await harness.call('read', { target: 'result', path: result.path }, 'parent', {
        maxBytes: 4096,
        budget,
      })
      expect(read.isError).toBeUndefined()
      expect(read.text).toContain('1:program-page')
    } finally {
      budget.close()
    }
  })

  it('keeps host results with their producing Agent without requiring the global grant', async () => {
    const hostRead = vi.fn<HostResultPort['read']>(async () => readPage('1:host-secret'))
    const access = makeAccess()
    const harness = makeHarness({
      access,
      hostResults: hostProvider(hostRead),
      hostMcp: hostMcpOf(async () => hostOverflow('host-grant')),
    })
    const host = await harness.call('mcp_tool_call', {
      target: 'global',
      server: 'host',
      tool: 'big',
      arguments: {},
      timeout_ms: 5_000,
    })
    const path = storedPath(host)

    await access.registerManaged('parent', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo-a' }] },
    })
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'global' }] },
    })
    hostRead.mockClear()
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 1 })
    expect(listed.text).toContain(path)
    const read = await harness.call('read', { target: 'result', path })
    expect(read.text).toContain('1:host-secret')
    expect(hostRead).toHaveBeenCalledTimes(1)
    expect(hostRead.mock.calls[0]?.[0]).toBe('parent')

    const childList = await harness.call('read', { target: 'result', path: '.' }, 'child')
    expect(childList.value).toMatchObject({ total: 0, results: [] })
    const child = await harness.call('read', { target: 'result', path }, 'child')
    expect(failureOf(child)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(hostRead).toHaveBeenCalledTimes(1)
  })

  it('serves only the selected page from the original provider with its local id', async () => {
    const hostRead = vi.fn<HostResultPort['read']>(async () => readPage('1:host-selected', ['2-2']))
    const harness = makeHarness({
      hostResults: hostProvider(hostRead),
      hostMcp: hostMcpOf(async () => hostOverflow('host-page-local')),
    })
    const host = await harness.call('mcp_tool_call', {
      target: 'global',
      server: 'host',
      tool: 'big',
      arguments: {},
      timeout_ms: 5_000,
    })
    const hostPath = storedPath(host)
    const hostPage = await harness.call('read', {
      target: 'result',
      path: hostPath,
      selector: ['2-2'],
    })
    expect(hostRead.mock.calls).toEqual([['parent', 'host-page-local', { selector: ['2-2'] }]])
    expect(hostPage.text).toContain(
      `1:host-selected\nnext: read { target: "result", path: ${JSON.stringify(hostPath)}, selector: ["2-2"] }`,
    )

    const node = await storedShell(harness, 'node:alpha', 'node-page-local')
    harness.routes['result.read'] = () => readPage('1:node-selected', ['2-3'])
    harness.rpcCalls.length = 0
    const nodePage = await harness.call('read', {
      target: 'result',
      path: node.path,
      selector: ['2-3'],
    })
    expect(harness.rpcCalls).toEqual([
      expect.objectContaining({
        node: 'alpha',
        method: 'result.read',
        params: { id: 'node-page-local', selector: ['2-3'] },
      }),
    ])
    expect(nodePage.value).toMatchObject({
      text: '1:node-selected',
      next_selector: ['2-3'],
    })
    expect(nodePage.text).toContain(
      `1:node-selected\nnext: read { target: "result", path: ${JSON.stringify(node.path)}, selector: ["2-3"] }`,
    )
  })

  it('keeps execution facts but publishes no link when registration fails', async () => {
    const harness = makeHarness()
    harness.index.fail = true
    harness.routes['shell.run'] = () => shellResult('unregistered-local')
    const produced = await harness.call('shell', {
      target: 'node:alpha',
      command: 'echo ok',
      timeout_ms: 20_000,
    })
    expect(produced.isError).toBeUndefined()
    expect(produced.value).toMatchObject({ resolved_as: 'bash', tail: { stdout: 'ok' } })
    expect(produced.execution?.storageError).toBe('result_unavailable')
    expect(produced.execution?.stored).toBeUndefined()
    expect(produced.text).toContain('registration unavailable')
    expect(produced.text).not.toContain('read { target: "result"')
    expect(harness.index.load('parent')).toEqual([])
    expect(harness.rpcCalls.filter((entry) => entry.method === 'shell.run')).toHaveLength(1)

    harness.index.fail = false
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
  })

  it('refuses result registration when the deployment has no index, while omission keeps an in-memory store', async () => {
    const withoutIndex = makeHarness({ store: null })
    withoutIndex.routes['shell.run'] = () => shellResult('no-index')
    const refused = await withoutIndex.call('shell', {
      target: 'node:alpha',
      command: 'echo ok',
      timeout_ms: 20_000,
    })
    expect(refused.execution?.storageError).toBe('result_unavailable')
    expect(refused.execution?.stored).toBeUndefined()
    expect(refused.text).not.toContain('read { target: "result"')

    const memory = makeHarness({ omitIndex: true })
    const first = await storedShell(memory, 'node:alpha', 'memory-local')
    const second = await storedShell(memory, 'node:alpha', 'memory-local')
    expect(second.path).toBe(first.path)
    memory.routes['result.read'] = () => readPage('1:memory-page')
    const read = await memory.call('read', { target: 'result', path: first.path })
    expect(read.text).toContain('1:memory-page')
  })

  it('does not register malicious business fields that look like result addresses', async () => {
    const fake = 'f'.repeat(32)
    const harness = makeHarness({
      hostMcp: hostMcpOf(async () => ({
        value: {
          result: '1:inline answer',
          target: 'result',
          path: fake,
          result_id: fake,
          selector: ['1-1'],
        },
        facts: resultFacts(1),
      })),
    })
    const answer = await harness.call('mcp_tool_call', {
      target: 'global',
      server: 'host',
      tool: 'inline',
      arguments: {},
      timeout_ms: 5_000,
    })
    expect(answer.execution?.stored).toBeUndefined()
    expect(answer.execution?.storageError).toBeUndefined()
    expect(harness.index.load('parent')).toEqual([])
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    const refused = await harness.call('read', { target: 'result', path: fake })
    expect(failureOf(refused)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
  })

  it('keeps a repeated provider result stable and reuses its one logical address', async () => {
    const harness = makeHarness()
    harness.routes['shell.run'] = () => shellResult('same-result')
    const first = await harness.call('shell', {
      target: 'node:alpha',
      command: 'echo first',
      timeout_ms: 20_000,
    })
    const second = await harness.call('shell', {
      target: 'node:alpha',
      command: 'echo second',
      timeout_ms: 20_000,
    })
    const firstPath = storedPath(first)
    const secondPath = storedPath(second)
    expect(secondPath).toBe(firstPath)
    expect(second.execution?.stored).toEqual(first.execution?.stored)
    expect(harness.index.load('parent')).toHaveLength(1)
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 1 })

    harness.routes['result.read'] = () => readPage('1:same-page')
    const read = await harness.call('read', { target: 'result', path: firstPath })
    expect(read.text).toContain('1:same-page')
  })
})
