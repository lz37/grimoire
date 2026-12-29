import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { CoreError } from '#arcanist/domain/errors'
import {
  mcpList,
  mcpReload,
  mcpResource,
  mcpResources,
  mcpToolCall,
  mcpToolDescribe,
} from '#arcanist/operations/mcp'
import { validateArguments } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { ToolContext } from '#arcanist/tools/spec'

const ok = async () => ({ value: {}, text: 'ok' })

function context(target: ResolvedTarget, overrides: Partial<ToolContext> = {}): OperationContext {
  return { ...makeContext(overrides), target }
}

/** Bindings that hold one workspace on `dev`, so a ws target resolves. */
function bindingsHolding(node: string): ToolContext['bindings'] {
  return {
    ...makeContext().bindings,
    nodesFor: () => [node],
    root: (owner, workspace) => `/roots/${owner}/${workspace}`,
  }
}

const dev: ResolvedTarget = { kind: 'node', node: 'dev' }
const project: ResolvedTarget = { kind: 'workspace', node: 'dev', workspace: 'proj' }
const host: ResolvedTarget = { kind: 'global' }

describe('mcpList', () => {
  it('forwards the server and logical selector through a workspace target', async () => {
    const list = vi.fn(ok)
    const ctx = context(project, { bindings: bindingsHolding('dev'), mcp: mcpWith({ list }) })

    await mcpList({ server: 'files', selector: ['1-32'] }, ctx)

    expect(list).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      ['1-32'],
    )
  })

  it('lists every server from a node target', async () => {
    const list = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ list }) })

    await mcpList({}, ctx)

    expect(list).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      undefined,
      undefined,
    )
  })

  it('pages the whole catalog without naming a server', async () => {
    const list = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ list }) })

    await mcpList({ selector: ['folded:1-12'] }, ctx)

    expect(list).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      undefined,
      ['folded:1-12'],
    )
  })

  it('accepts raw because the catalog is a rendered document', async () => {
    const list = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ list }) })

    await mcpList({ server: 'files', selector: ['raw'] }, ctx)

    expect(list).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      ['raw'],
    )
  })

  it('routes a global target to the host plane and never to a node', async () => {
    const list = vi.fn(ok)
    const hostList = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ list, hostList }) })

    await mcpList({ server: 'files', selector: ['1-32'] }, ctx)

    expect(hostList).toHaveBeenCalledWith('files', ['1-32'])
    expect(list).not.toHaveBeenCalled()
  })

  it('lists every host server when a global call names none', async () => {
    const list = vi.fn(ok)
    const hostList = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ list, hostList }) })

    await mcpList({}, ctx)

    expect(hostList).toHaveBeenCalledWith(undefined, undefined)
    expect(list).not.toHaveBeenCalled()
  })

  it('pages the whole host catalog without naming a server', async () => {
    const hostList = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ hostList }) })

    await mcpList({ selector: ['folded:1-12'] }, ctx)

    expect(hostList).toHaveBeenCalledWith(undefined, ['folded:1-12'])
  })

  it('keeps a node target on the node plane', async () => {
    const list = vi.fn(ok)
    const hostList = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ list, hostList }) })

    await mcpList({}, ctx)

    expect(list).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      undefined,
      undefined,
    )
    expect(hostList).not.toHaveBeenCalled()
  })
})

describe('mcpResources', () => {
  it('forwards the one required server and its logical selector', async () => {
    const resources = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ resources }) })

    await mcpResources({ server: 'files', selector: ['33-64'] }, ctx)

    expect(resources).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      ['33-64'],
    )
  })

  it('accepts raw because the listing is a rendered document', async () => {
    const resources = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ resources }) })

    await mcpResources({ server: 'files', selector: ['raw'] }, ctx)

    expect(resources).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      ['raw'],
    )
  })
  it('routes a global resource list only to the host plane', async () => {
    const resources = vi.fn(ok)
    const hostResources = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ resources, hostResources }) })

    await mcpResources({ server: 'files', selector: ['33-64'] }, ctx)

    expect(hostResources).toHaveBeenCalledWith('files', ['33-64'])
    expect(resources).not.toHaveBeenCalled()
  })
})

describe('mcpResource', () => {
  it('forwards the URI and logical selector without an inline budget', async () => {
    const resource = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ resource }) })

    await mcpResource({ server: 'files', uri: 'file:///tmp/a', selector: ['100-200'] }, ctx)

    expect(resource).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'file:///tmp/a',
      ['100-200'],
    )
  })

  it('accepts raw because a resource read is real lines', async () => {
    const resource = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ resource }) })

    await mcpResource({ server: 'files', uri: 'file:///tmp/a', selector: ['raw'] }, ctx)

    expect(resource).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'file:///tmp/a',
      ['raw'],
    )
  })

  it('routes a global resource read only to the host plane', async () => {
    const resource = vi.fn(ok)
    const hostResource = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ resource, hostResource }) })

    await mcpResource({ server: 'files', uri: 'memo://a', selector: ['2-2'] }, ctx)

    expect(hostResource).toHaveBeenCalledWith('files', 'memo://a', ['2-2'])
    expect(resource).not.toHaveBeenCalled()
  })

  it('passes programBytes to the host resource read only with a program budget', async () => {
    const resource = vi.fn(ok)
    const hostResource = vi.fn(ok)
    const ctx = context(host, {
      mcp: mcpWith({ resource, hostResource }),
      program: { maxBytes: 4096 },
    })

    await mcpResource({ server: 'files', uri: 'memo://blob' }, ctx)

    expect(hostResource).toHaveBeenCalledWith('files', 'memo://blob', undefined, {
      programBytes: 4096,
    })
    expect(resource).not.toHaveBeenCalled()
  })
})

describe('mcpToolDescribe', () => {
  it('forwards the server and tool', async () => {
    const describeTool = vi.fn(ok)
    const ctx = context(project, {
      bindings: bindingsHolding('dev'),
      mcp: mcpWith({ describe: describeTool }),
    })

    await mcpToolDescribe({ server: 'files', tool: 'read_file' }, ctx)

    expect(describeTool).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'read_file',
      [],
    )
  })

  it('forwards the selector that pages the static description', async () => {
    const describeTool = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ describe: describeTool }) })

    await mcpToolDescribe({ server: 'files', tool: 'read_file', selector: ['1-40'] }, ctx)

    expect(describeTool).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'read_file',
      ['1-40'],
    )
  })

  it('accepts raw because the description is a rendered document', async () => {
    const describeTool = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ describe: describeTool }) })

    await mcpToolDescribe({ server: 'files', tool: 'read_file', selector: ['raw'] }, ctx)

    expect(describeTool).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'read_file',
      ['raw'],
    )
  })

  it('routes a global describe only to the host schema-ts renderer', async () => {
    const describeTool = vi.fn(ok)
    const hostDescribe = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ describe: describeTool, hostDescribe }) })

    await mcpToolDescribe({ server: 'files', tool: 'read_file', selector: ['1-40'] }, ctx)

    expect(hostDescribe).toHaveBeenCalledWith('files', 'read_file', ['1-40'])
    expect(describeTool).not.toHaveBeenCalled()
  })
})

describe('mcpToolCall', () => {
  it('passes the arguments object through unchanged', async () => {
    let received: unknown
    const call = vi.fn(async (_scope: unknown, _server: unknown, _tool: unknown, args: unknown) => {
      received = args
      return { value: {}, text: 'ok' }
    })
    const ctx = context(dev, { mcp: mcpWith({ call }) })
    const args = { path: '/tmp/a', options: { lines: [1, 2] } }

    await mcpToolCall(
      { server: 'files', tool: 'read_file', arguments: args, timeout_ms: 5000 },
      ctx,
    )

    expect(call).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'read_file',
      args,
      undefined,
      { deadlineMs: 5000, signal: ctx.signal },
    )
    expect(received).toBe(args)
  })

  it('calls with an empty object when the tool takes no arguments', async () => {
    const call = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ call }) })

    await mcpToolCall({ server: 'files', tool: 'ping', timeout_ms: 5000 }, ctx)

    expect(call).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'ping',
      {},
      undefined,
      { deadlineMs: 5000, signal: ctx.signal },
    )
  })

  it('forwards an explicit timeout as the node request deadline', async () => {
    const call = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ call }) })

    await mcpToolCall({ server: 'files', tool: 'ping', timeout_ms: 5 }, ctx)

    expect(call.mock.calls[0]).toEqual([
      { node: 'dev', workspace: undefined, root: undefined },
      'files',
      'ping',
      {},
      undefined,
      { deadlineMs: 5, signal: ctx.signal },
    ])
  })

  it('forwards the millisecond budget and the caller signal to the host plane', async () => {
    const call = vi.fn(ok)
    const hostCall = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ call, hostCall }) })
    const args = { path: '/tmp/a', options: { lines: [1, 2] } }

    await mcpToolCall(
      { server: 'files', tool: 'read_file', arguments: args, timeout_ms: 2500 },
      ctx,
    )

    expect(hostCall).toHaveBeenCalledWith('files', 'read_file', args, {
      timeout: 2500,
      signal: ctx.signal,
      agent: ctx.agentId,
    })
    expect(call).not.toHaveBeenCalled()
  })

  it('calls the host with an empty object when the tool takes no arguments', async () => {
    const hostCall = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ hostCall }) })

    await mcpToolCall({ server: 'files', tool: 'ping', timeout_ms: 1000 }, ctx)

    expect(hostCall).toHaveBeenCalledWith(
      'files',
      'ping',
      {},
      {
        timeout: 1000,
        signal: ctx.signal,
        agent: ctx.agentId,
      },
    )
  })

  it('keeps a workspace target on the node plane with the explicit budget', async () => {
    const call = vi.fn(ok)
    const hostCall = vi.fn(ok)
    const ctx = context(project, {
      bindings: bindingsHolding('dev'),
      mcp: mcpWith({ call, hostCall }),
    })

    await mcpToolCall({ server: 'files', tool: 'ping', timeout_ms: 2500 }, ctx)

    expect(call).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      'ping',
      {},
      undefined,
      { deadlineMs: 2500, signal: ctx.signal },
    )
    expect(hostCall).not.toHaveBeenCalled()
  })

  it('passes programBytes to the host only when the call context carries a program budget', async () => {
    const hostCall = vi.fn(ok)
    const ctx = context(host, {
      mcp: mcpWith({ hostCall }),
      program: { maxBytes: 4096 },
    })

    await mcpToolCall({ server: 'files', tool: 'ping', timeout_ms: 1000 }, ctx)

    expect(hostCall).toHaveBeenCalledWith(
      'files',
      'ping',
      {},
      {
        timeout: 1000,
        signal: ctx.signal,
        agent: ctx.agentId,
        programBytes: 4096,
      },
    )
  })

  it('applies the Pkl default only on omission and keeps an explicit MCP call budget', async () => {
    const contract = CONTRACTS.find((entry) => entry.name === 'mcp_tool_call')
    if (contract === undefined) throw new Error('missing mcp_tool_call contract')
    const omitted = validateArguments(contract.parameters, { server: 'files', tool: 'ping' })
    expect(omitted.timeout_ms).toBe(120_000)
    const explicit = validateArguments(contract.parameters, {
      server: 'files',
      tool: 'ping',
      timeout_ms: 5,
    })
    expect(explicit.timeout_ms).toBe(5)
  })

  it('leaves an unvalidated omission to the contract boundary instead of inventing a budget', async () => {
    const hostCall = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ hostCall }) })

    await expect(mcpToolCall({ server: 'files', tool: 'ping' }, ctx)).rejects.toThrow(
      'validated argument timeout_ms is not a number',
    )
    expect(hostCall).not.toHaveBeenCalled()
  })
})

describe('mcpReload', () => {
  it('reloads the named workspace server with the caller wait budget', async () => {
    const control = vi.fn(ok)
    const reload = vi.fn(ok)
    const ctx = context(project, {
      bindings: bindingsHolding('dev'),
      mcp: mcpWith({ control, reload }),
    })

    await mcpReload({ server: 'files', timeout_ms: 5000 }, ctx)

    expect(reload).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'files',
      5000,
    )
    expect(control).not.toHaveBeenCalled()
  })

  it('acts on every configured server when none is named', async () => {
    const reload = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ reload }) })

    await mcpReload({ timeout_ms: 5000 }, ctx)

    expect(reload).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      undefined,
      5000,
    )
    expect(reload.mock.calls[0]).toHaveLength(3)
  })

  it('routes a global reload only to the host single-flight runtime', async () => {
    const reload = vi.fn(ok)
    const hostReload = vi.fn(ok)
    const ctx = context(host, { mcp: mcpWith({ reload, hostReload }) })

    await mcpReload({ server: 'files', timeout_ms: 2500 }, ctx)

    expect(hostReload).toHaveBeenCalledWith('files', 2500)
    expect(reload).not.toHaveBeenCalled()
  })

  it('applies the Pkl MCP reload default only when timeout is omitted', async () => {
    const contract = CONTRACTS.find((entry) => entry.name === 'mcp_reload')
    if (contract === undefined) throw new Error('missing mcp_reload contract')
    const omitted = validateArguments(contract.parameters, {})
    expect(omitted.timeout_ms).toBe(60_000)
    const reload = vi.fn(ok)
    const ctx = context(dev, { mcp: mcpWith({ reload }) })

    await mcpReload(omitted, ctx)

    expect(reload).toHaveBeenCalledWith(
      { node: 'dev', workspace: undefined, root: undefined },
      undefined,
      60_000,
    )
  })
})

describe('structured failures', () => {
  it('lets a source failure cross with its code and data intact', async () => {
    const list = vi.fn(async () => {
      throw new CoreError('mcp_unavailable', 'server is down', { reason: 'idle_stopped' })
    })
    const ctx = context(dev, { mcp: mcpWith({ list }) })

    await expect(mcpList({}, ctx)).rejects.toMatchObject({
      code: 'mcp_unavailable',
      message: 'server is down',
      data: { reason: 'idle_stopped' },
    })
  })
})

function mcpWith(overrides: Partial<ToolContext['mcp']>): ToolContext['mcp'] {
  return {
    list: vi.fn(ok),
    describe: vi.fn(ok),
    resources: vi.fn(ok),
    call: vi.fn(ok),
    resource: vi.fn(ok),
    control: vi.fn(ok),
    reload: vi.fn(ok),
    hostList: vi.fn(ok),
    hostResources: vi.fn(ok),
    hostResource: vi.fn(ok),
    hostDescribe: vi.fn(ok),
    hostReload: vi.fn(ok),
    hostCall: vi.fn(ok),
    ...overrides,
  }
}
