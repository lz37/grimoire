/**
 * `read res://ws/...` as the model meets it: one live `workspace.list` per call.
 *
 * The adapter is exercised directly, so every assertion is about the request it
 * sends and the JSON window it returns. Nothing here is cached: a second read
 * is a second request, an empty collection is a successful answer, and a
 * workspace the node no longer holds fails as `ws_unknown` instead of a
 * remembered row.
 */
import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { NodeRegistry, SigilError, type LinkRequestOptions, type NodeIdentity } from 'sigil'
import { workspaceReadResource } from '#src/tools/read/resources/workspace'
import type {
  ReadContext,
  ReadTarget,
  TextReadValue,
  WorkspaceReadPlan,
} from '#src/tools/read/types'
import type { RemoteFsDeps, RemoteLink } from '#src/tools/remote'
import { READ_DEFAULT_LIMIT } from '#src/tools/read/window'

const ALPHA: NodeIdentity = {
  node_id: 'n_alpha',
  name: 'alpha',
  os: 'linux',
  arch: 'x64',
  capabilities: ['fs', 'shell'],
  shells: { bash: { available: true, path: '/bin/bash' } },
  description: '',
}

/** Every admission in these tests happens at one instant, so rows compare. */
const ADMITTED_AT = new Date('2026-01-01T00:00:00.000Z')

const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

/** One recorded `workspace.list`. */
interface Recorded {
  readonly method: string
  readonly params: unknown
  readonly deadlineMs: number
}

/** One workspace descriptor as the node would report it. */
function workspace(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    path: `/home/zero/${name}`,
    status: 'stopped',
    lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
    mcp: [{ server: 'docs', status: 'stopped' }],
    ...overrides,
  }
}

/** One node registry holding alpha, online unless the test says otherwise. */
function registryWithAlpha(online = true): NodeRegistry {
  const registry = new NodeRegistry()
  const admitted = registry.admit(ALPHA, ADMITTED_AT)
  if (!admitted.ok) throw new Error('alpha was refused')
  if (!online) registry.markOffline(ALPHA.node_id, admitted.generation, ADMITTED_AT)
  return registry
}

/**
 * One adapter context whose link answers whatever `reply` returns.
 *
 * `reply` may return an `Error` to simulate a wire failure with its own code.
 * @returns the context and every request it received, in order.
 */
function serve(reply: (method: string) => unknown): {
  readonly context: ReadContext
  readonly calls: Recorded[]
} {
  const calls: Recorded[] = []
  const link: RemoteLink = {
    async request<Result = unknown>(
      method: string,
      params: unknown,
      options: LinkRequestOptions,
    ): Promise<Result> {
      calls.push({ method, params, deadlineMs: options.deadlineMs })
      const answer = await reply(method)
      if (answer instanceof Error) throw answer
      return answer as Result
    },
  }
  const registry = registryWithAlpha()
  const deps = {
    registry,
    linkFor: (nodeId: string) => (nodeId === ALPHA.node_id ? link : undefined),
    grants: { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } },
  } as unknown as RemoteFsDeps
  return { context: { deps, exec: EXEC }, calls }
}

/** The target the dispatcher would hand the adapter for one spelling. */
function targetOf(base: string, selector?: string): ReadTarget {
  return {
    uri: selector === undefined ? base : `${base}${selector}`,
    base,
    ...(selector === undefined ? {} : { selector }),
    offset: 1,
    limit: READ_DEFAULT_LIMIT,
  }
}

/** The plan for one address the adapter must recognize. */
function planOf(base: string, selector?: string): WorkspaceReadPlan {
  const plan = workspaceReadResource.parse(targetOf(base, selector))
  if (plan === undefined) throw new Error(`${base} is not a workspace resource`)
  return plan
}

/** The text window for one recognized address. */
async function readText(
  context: ReadContext,
  base: string,
  selector?: string,
): Promise<TextReadValue> {
  return (await workspaceReadResource.read(planOf(base, selector), context)) as TextReadValue
}

/** The whole text of one window, parsed back for structural assertions. */
function jsonOf(value: TextReadValue): unknown {
  return JSON.parse(value.lines.map((line) => line.text).join('\n'))
}

describe('res://ws planning', () => {
  it('keeps the shared window and selector on both shapes', () => {
    const collection = workspaceReadResource.parse({
      uri: 'res://ws/alpha:2-3',
      base: 'res://ws/alpha',
      selector: ':2-3',
      offset: 5,
      limit: 10,
    })
    expect(collection).toMatchObject({
      kind: 'workspace-collection',
      node: 'alpha',
      uri: 'res://ws/alpha',
      selector: ':2-3',
      offset: 5,
      limit: 10,
    })
    const meta = planOf('res://ws/alpha/proj/meta')
    expect(meta).toMatchObject({
      kind: 'workspace-meta',
      node: 'alpha',
      workspace: 'proj',
      offset: 1,
      limit: READ_DEFAULT_LIMIT,
    })
    expect(meta.selector).toBeUndefined()
  })

  it('rejects every other address under the root', () => {
    for (const address of [
      'res://ws',
      'res://ws/',
      'res://ws/alpha/proj',
      'res://ws/alpha/proj/status',
      'res://ws/alpha/proj/meta/extra',
      'res://ws/*/proj/meta',
      'res://node/alpha/meta',
    ]) {
      expect(workspaceReadResource.parse(targetOf(address)), address).toBeUndefined()
    }
  })
})

describe('reading a workspace collection', () => {
  it('asks the node once and projects the live list as sorted JSON', async () => {
    const { context, calls } = serve(() => ({
      workspaces: [workspace('proj'), workspace('lib', { status: 'running' })],
    }))
    const value = await readText(context, 'res://ws/alpha')

    expect(calls).toEqual([{ method: 'workspace.list', params: {}, deadlineMs: 10_000 }])
    expect(value.path).toBe('res://ws/alpha')
    expect(value.content_type).toBe('application/json')
    expect(jsonOf(value)).toEqual({
      workspaces: [
        {
          uri: 'res://ws/alpha/proj',
          name: 'proj',
          path: '/home/zero/proj',
          status: 'stopped',
          lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
          mcp: [{ server: 'docs', status: 'stopped' }],
        },
        {
          uri: 'res://ws/alpha/lib',
          name: 'lib',
          path: '/home/zero/lib',
          status: 'running',
          lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
          mcp: [{ server: 'docs', status: 'stopped' }],
        },
      ],
    })
    // Keys are sorted, so the same node snapshot always renders the same lines.
    expect(value.lines.slice(0, 3).map((line) => line.text)).toEqual([
      '{',
      '  "workspaces": [',
      '    {',
    ])
  })

  it('treats an empty collection as a successful answer', async () => {
    const { context } = serve(() => ({ workspaces: [] }))
    const value = await readText(context, 'res://ws/alpha')
    expect(jsonOf(value)).toEqual({ workspaces: [] })
  })

  it('asks the node again on every read and honours a local selector', async () => {
    const { context, calls } = serve(() => ({ workspaces: [workspace('proj')] }))
    await readText(context, 'res://ws/alpha')
    await readText(context, 'res://ws/alpha')
    await readText(context, 'res://ws/alpha', ':2')

    expect(calls).toHaveLength(3)
    const value = await readText(context, 'res://ws/alpha', ':2')
    expect(value.lines.map((line) => line.number)).toEqual([2])
  })
})

describe('reading one workspace descriptor', () => {
  it('selects the named workspace out of the same list request', async () => {
    const { context, calls } = serve(() => ({
      workspaces: [workspace('lib'), workspace('proj', { status: 'degraded' })],
    }))
    const value = await readText(context, 'res://ws/alpha/proj/meta')

    expect(calls).toEqual([{ method: 'workspace.list', params: {}, deadlineMs: 10_000 }])
    expect(jsonOf(value)).toEqual({
      uri: 'res://ws/alpha/proj',
      name: 'proj',
      path: '/home/zero/proj',
      status: 'degraded',
      lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
      mcp: [{ server: 'docs', status: 'stopped' }],
    })
  })

  it('fails ws_unknown when the node answered without that workspace', async () => {
    const { context } = serve(() => ({ workspaces: [workspace('lib')] }))
    await expect(readText(context, 'res://ws/alpha/proj/meta')).rejects.toMatchObject({
      code: 'ws_unknown',
    })
  })
})

describe('workspace read failures', () => {
  it('fails node_unknown and node_offline instead of answering locally', async () => {
    const { context } = serve(() => ({ workspaces: [] }))
    await expect(readText(context, 'res://ws/ghost')).rejects.toMatchObject({
      code: 'node_unknown',
    })

    const offline = {
      deps: { registry: registryWithAlpha(false) } as unknown as RemoteFsDeps,
      exec: EXEC,
    }
    await expect(readText(offline, 'res://ws/alpha')).rejects.toMatchObject({
      code: 'node_offline',
    })
  })

  it('fails upstream_error on a half-formed workspace', async () => {
    const { context } = serve(() => ({ workspaces: [{ name: 'proj' }] }))
    await expect(readText(context, 'res://ws/alpha')).rejects.toMatchObject({
      code: 'upstream_error',
    })
  })

  it('propagates the node failure code with the node in the message', async () => {
    const { context } = serve(() => new SigilError('timeout', 'socket closed'))
    const failure = await readText(context, 'res://ws/alpha').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SigilError)
    if (!(failure instanceof SigilError)) throw new Error('expected a SigilError')
    expect(failure.code).toBe('timeout')
    expect(failure.message).toBe('alpha: socket closed')
  })
})

describe('narrowing a replayed workspace value', () => {
  it('accepts its own JSON value and rejects another content type', async () => {
    const { context } = serve(() => ({ workspaces: [] }))
    const value = await readText(context, 'res://ws/alpha')
    const raw = value as unknown as JsonValue
    expect(workspaceReadResource.narrow(raw, planOf('res://ws/alpha'))).toEqual(value)
    const wrongType = { ...value, content_type: 'text/plain' } as unknown as JsonValue
    expect(workspaceReadResource.narrow(wrongType, planOf('res://ws/alpha'))).toBeUndefined()
  })
})
