/**
 * The filesystem adapter, called exactly the way the read dispatcher calls it.
 *
 * This is the only readable resource that reaches a node, so the contract under
 * test is the wire call and its observation: the window and selector fallback
 * the node receives, the caps this side still applies to the answer, and the
 * fact that only a present or confirmed-absent outcome is recorded.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { NodeRegistry, SigilError, type LinkRequestOptions } from 'sigil'
import type { GrantTable } from '#src/grant'
import { fsReadResource } from '#src/tools/read/resources/fs'
import type { FsReadPlan, FsReadValue, ReadTarget } from '#src/tools/read/types'
import type { RemoteFsDeps, RemoteLink } from '#src/tools/remote'

/** One recorded request, as the stub node received it. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
  /** Roots the caller's grant resolved to on this node. */
  readonly grantRoots?: readonly string[]
}

/** The broad grant these tests run under: the one node they connect, rooted at `/`. */
const GRANT: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } }

/** One observation the adapter emitted. */
interface Observed {
  readonly target: FsTarget
  readonly observation: FsObservation
}

/** The node side of one test: a registry, a recording link, and the emitted observations. */
interface Plane {
  readonly deps: RemoteFsDeps
  readonly calls: Call[]
  readonly observed: Observed[]
}

/**
 * Build one node-backed plane.
 * @param answer - what the stub node returns, or the `SigilError` it throws.
 */
function plane(answer: () => unknown, grants: GrantTable = GRANT): Plane {
  const ctx = new Context()
  const registry = new NodeRegistry()
  registry.admit(
    {
      node_id: 'node-1',
      name: 'alpha',
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    new Date('2026-10-29T00:00:00.000Z'),
  )
  const calls: Call[] = []
  const link: RemoteLink = {
    async request<Result>(
      method: string,
      params: unknown,
      options: LinkRequestOptions,
    ): Promise<Result> {
      const record =
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      calls.push({ method, params: record, grantRoots: options.grantRoots })
      return answer() as Result
    },
  }
  const observed: Observed[] = []
  ctx.on('fs/observed', (reported, observation) => {
    observed.push({ target: reported, observation })
  })
  const deps: RemoteFsDeps = {
    registry,
    linkFor: (nodeId: string) => (nodeId === 'node-1' ? link : undefined),
    grants,
    ctx,
  }
  return { deps, calls, observed }
}

/** One target the dispatcher would build, with its selector already split off. */
function target(
  uri: string,
  options: { selector?: string; offset?: number; limit?: number } = {},
): ReadTarget {
  const { selector } = options
  return {
    uri,
    base: selector === undefined ? uri : uri.slice(0, uri.length - selector.length),
    ...(selector === undefined ? {} : { selector }),
    offset: options.offset ?? 1,
    limit: options.limit ?? 2000,
  }
}

/** Parse one address that must be this adapter's own shape. */
function planOf(
  uri: string,
  options: { selector?: string; offset?: number; limit?: number } = {},
): FsReadPlan {
  const plan = fsReadResource.parse(target(uri, options))
  if (plan?.kind !== 'fs') throw new Error(`${uri} was not an fs text address`)
  return plan
}

/** A tool execution carrying only what the adapter reads. */
function exec(): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: { id: 'agent-1', session: {} },
  } as unknown as ToolRunContext
}

/** One successful `fs.read` result. */
function result(overrides: Record<string, unknown> = {}): unknown {
  return {
    path: '/home/zero/notes.txt',
    offset: 1,
    lines: [{ number: 1, text: 'alpha' }],
    totalLines: 1,
    version: 'v1',
    resolved_as: 'literal',
    ...overrides,
  }
}

/** Run a call that must fail synchronously, returning its error. */
function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

describe('fs read resource', () => {
  it('owns only the exact filesystem root and keeps the selector off the window', () => {
    expect(fsReadResource.root).toBe('res://fs')
    const plan = planOf('res://fs/alpha/abs/home/zero/notes.txt:12', {
      selector: ':12',
      offset: 3,
      limit: 5,
    })
    expect(plan).toMatchObject({
      kind: 'fs',
      uri: 'res://fs/alpha/abs/home/zero/notes.txt:12',
      node: 'alpha',
      path: '/home/zero/notes.txt',
      selector: ':12',
      offset: 3,
      limit: 5,
    })
    expect(plan.workspace).toBeUndefined()
  })

  it('refuses an address outside res://fs before any I/O', () => {
    expect(thrown(() => fsReadResource.parse(target('res://docs/read')))).toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('only res://fs addresses a remote file'),
    })
  })

  it('sends the caller window plus the selector fallback and records presence', async () => {
    const bus = plane(() => result())
    const plan = planOf('res://fs/alpha/ws/demo/src/a.ts:50+150', {
      selector: ':50+150',
      offset: 2,
      limit: 10,
    })

    const value = await fsReadResource.read(plan, { deps: bus.deps, exec: exec() })

    expect(bus.calls).toEqual([
      {
        method: 'fs.read',
        params: {
          path: 'src/a.ts',
          selectorFallback: ':50+150',
          offset: 2,
          limit: 10,
          workspace: 'demo',
        },
        grantRoots: ['/'],
      },
    ])
    expect(value).toMatchObject({
      path: '/home/zero/notes.txt',
      version: 'v1',
      resolved_as: 'literal',
    })
    expect(bus.observed).toMatchObject([{ observation: { kind: 'present', version: 'v1' } }])
    // The identity is the workspace form plus the literal path, never the selector.
    expect(bus.observed[0]?.target.targetKey).toBe(
      JSON.stringify(['node-1', 'ws', 'demo', 'src/a.ts']),
    )
  })

  it('caps the node answer to the caller window', async () => {
    const bus = plane(() =>
      result({
        lines: [
          { number: 1, text: 'a' },
          { number: 2, text: 'b' },
          { number: 3, text: 'c' },
        ],
        totalLines: 3,
      }),
    )
    const plan = planOf('res://fs/alpha/abs/home/zero/notes.txt', { limit: 2 })

    const value = await fsReadResource.read(plan, { deps: bus.deps, exec: exec() })
    if (!('lines' in value)) throw new Error('expected a text window')

    expect(value.lines.map((line) => line.text)).toEqual(['a', 'b'])
  })

  it('records absence only for a confirmed missing path', async () => {
    const missing = plane(() => {
      throw new SigilError('path_invalid', 'no such file on this node', {
        data: { reason: 'not_found' },
      })
    })

    await expect(
      fsReadResource.read(planOf('res://fs/alpha/abs/home/zero/notes.txt'), {
        deps: missing.deps,
        exec: exec(),
      }),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(missing.observed).toMatchObject([{ observation: { kind: 'absent' } }])
  })

  it('records nothing when the failure says nothing about presence', async () => {
    const denied = plane(() => {
      throw new SigilError('path_denied', 'the node refused this root')
    })

    await expect(
      fsReadResource.read(planOf('res://fs/alpha/abs/home/zero/notes.txt'), {
        deps: denied.deps,
        exec: exec(),
      }),
    ).rejects.toMatchObject({ code: 'path_denied' })
    expect(denied.observed).toEqual([])
  })

  it('names the association from the workspace the node reported', () => {
    const plan = planOf('res://fs/alpha/ws/demo/src/a.ts')
    const value: FsReadValue = {
      path: '/home/zero/notes.txt',
      offset: 1,
      lines: [{ number: 1, text: 'alpha' }],
      totalLines: 1,
      version: 'v1',
      resolved_as: 'literal',
      workspace: 'demo',
    }

    expect(fsReadResource.workspaceAddress?.(plan, 'demo')).toBe('res://ws/alpha/demo')
    expect(fsReadResource.note?.(plan, value)).toContain('workspace: res://ws/alpha/demo')
  })

  it('narrows a replayed value and declines incomplete metadata', () => {
    const plan = planOf('res://fs/alpha/abs/home/zero/notes.txt')
    const lines = [{ number: 1, text: 'alpha' }]
    const complete: JsonValue = {
      path: '/home/zero/notes.txt',
      offset: 1,
      lines,
      totalLines: 1,
      version: 'v1',
      resolved_as: 'literal',
    }
    const noVersion: JsonValue = {
      path: '/home/zero/notes.txt',
      offset: 1,
      lines,
      totalLines: 1,
      resolved_as: 'literal',
    }
    const unknownResolution: JsonValue = {
      path: '/home/zero/notes.txt',
      offset: 1,
      lines,
      totalLines: 1,
      version: 'v1',
      resolved_as: 'guess',
    }

    expect(fsReadResource.narrow(complete, plan)).toMatchObject({
      version: 'v1',
      resolved_as: 'literal',
    })
    expect(fsReadResource.narrow(noVersion, plan)).toBeUndefined()
    expect(fsReadResource.narrow(unknownResolution, plan)).toBeUndefined()
  })

  it('sends the caller’s granted roots with the read', async () => {
    const bus = plane(() => result())
    await fsReadResource.read(planOf('res://fs/alpha/abs/home/zero/notes.txt'), {
      deps: bus.deps,
      exec: exec(),
    })
    // A workspace-relative path cannot be checked here, so the node receives the
    // roots and canonicalizes the target itself.
    expect(bus.calls[0]?.grantRoots).toEqual(['/'])
  })

  it('refuses an ungranted node before any frame', async () => {
    const bus = plane(() => result(), {})
    await expect(
      fsReadResource.read(planOf('res://fs/alpha/abs/home/zero/notes.txt'), {
        deps: bus.deps,
        exec: exec(),
      }),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    expect(bus.calls).toEqual([])
    expect(bus.observed).toEqual([])
  })

  it('keeps the structured data of a node-side denial', async () => {
    const bus = plane(() => {
      throw new SigilError('grant_denied', 'the canonical target is outside the granted roots', {
        data: { node: 'alpha', reason: 'grant_root', path: '/srv/private/x' },
      })
    })

    // The node's own denial reaches the caller with its `data` intact; nothing is
    // collapsed into a bare message, and a denial is never recorded as absence.
    await expect(
      fsReadResource.read(planOf('res://fs/alpha/abs/srv/private/x'), {
        deps: bus.deps,
        exec: exec(),
      }),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'grant_root', path: '/srv/private/x' },
    })
    expect(bus.observed).toEqual([])
  })
})
