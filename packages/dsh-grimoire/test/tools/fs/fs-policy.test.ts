/**
 * The remote file tools inside the host's real filesystem policy plane.
 *
 * dsh's default composition puts `@deepseek-ai/dsh-fs-observation-policy` in
 * front of every write and edit: a read records the version it saw, a guarded
 * write or edit sends that version as its precondition, and an unread file is
 * refused before the node hears anything. These tests run that REAL policy
 * plugin on a REAL cordis context — not a hand-written stand-in — in front of
 * the remote tools, so the seam the plugin owns is exercised end to end:
 *
 * - the tools resolve an `FsTarget` whose key is the node identity plus the
 *   requested path, and two spellings of one file are deliberately two keys;
 * - `fs/write-intent` and `fs/edit-intent` answers become wire preconditions,
 *   and no answer means no precondition (the node's own unconditional
 *   behavior, which a deployment without the policy keeps);
 * - authoritative outcomes are reported back as `fs/observed`, which is what
 *   makes write-then-write and read-then-edit work without a second read;
 * - nothing is reported for a timeout, a denial, or any other failure that says
 *   nothing about whether the file exists.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyObservationPolicy } from '@deepseek-ai/dsh-fs-observation-policy'
import type { FsObservation, FsTarget, FsWriteIntent } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SigilError, NodeRegistry, type LinkRequestOptions } from 'sigil'
import type { GrantTable } from '#src/grant'
import { createEditTool } from '#src/tools/fs/edit'
import type { RemoteLink } from '#src/tools/remote'
import { createReadTool } from '#src/tools/read/tool'
import { createWriteTool } from '#src/tools/fs/write'

/** One recorded request, as a stub node received it. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
  /** Roots the caller's grant resolved to on this node. */
  readonly grantRoots?: readonly string[]
}

/** The broad grant these tests run under: the one node they connect, rooted at `/`. */
const GRANT: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } }

/** The plane one test runs against: a real event bus, a registry, one stub node. */
interface Plane {
  readonly ctx: Context
  readonly registry: NodeRegistry
  readonly calls: Call[]
  readonly read: ToolDefinition
  readonly write: ToolDefinition
  readonly edit: ToolDefinition
}

/**
 * Build one plane.
 *
 * @param answer - what the stub node does with each request: a result to return
 *   or a `SigilError` to throw.
 * @param options - `policy` installs the real observation policy; `nodeId` and
 *   `path` of the read result are the caller's business.
 */
function plane(
  answer: (method: string, params: Record<string, unknown>) => unknown,
  options: { readonly policy?: boolean; readonly grants?: GrantTable } = {},
): Plane {
  const ctx = new Context()
  if (options.policy ?? true) applyObservationPolicy(ctx)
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
      requestOptions: LinkRequestOptions,
    ): Promise<Result> {
      const record =
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      calls.push({ method, params: record, grantRoots: requestOptions.grantRoots })
      return answer(method, record) as Result
    },
  }
  const deps = {
    registry,
    linkFor: (nodeId: string) => (nodeId === 'node-1' ? link : undefined),
    grants: options.grants ?? GRANT,
    ctx,
  }
  return {
    ctx,
    registry,
    calls,
    read: createReadTool(deps),
    write: createWriteTool(deps),
    edit: createEditTool(deps),
  }
}

/** A tool execution carrying the session the policy keys observations by. */
function execFor(session: object, id = 'agent-1'): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: { id, session },
  } as unknown as ToolRunContext
}

/** One successful `fs.read` result at a given version, optionally workspace-associated. */
function readResult(version: string, workspace?: string): unknown {
  return {
    path: '/home/zero/doc.md',
    offset: 1,
    lines: [{ number: 1, text: 'alpha' }],
    totalLines: 1,
    version,
    resolved_as: 'literal',
    ...(workspace === undefined ? {} : { workspace }),
  }
}

/** One successful `fs.write` result. */
function writeResult(version: string): unknown {
  return {
    path: '/home/zero/doc.md',
    operation: 'updated',
    version,
    before: 'alpha\n',
    after: 'alpha\n',
  }
}

/** The precondition the last `fs.write` or `fs.edit` carried. */
function preconditionOf(plane: Plane): unknown {
  const last = plane.calls.at(-1)
  if (last === undefined) throw new Error('no request reached the node')
  return last.params.precondition
}

const WRITE_ARGS = { file_path: 'res://fs/alpha/abs/home/zero/doc.md', content: 'alpha\n' }
const EDIT_ARGS = {
  file_path: 'res://fs/alpha/abs/home/zero/doc.md',
  old_string: 'alpha',
  new_string: 'alpha\n',
}
const READ_ARGS = { file_path: 'res://fs/alpha/abs/home/zero/doc.md' }

describe('remote write inside the observation policy', () => {
  it('creates with an absent guard when the file was never read', async () => {
    const bus = plane(() => writeResult('v1'))
    const session = {}
    await bus.write.execute(WRITE_ARGS, execFor(session))

    // Unseen is a create-if-absent, never an unguarded overwrite.
    expect(preconditionOf(bus)).toEqual({ kind: 'absent' })
  })

  it('replaces at the observed version and carries the new version forward', async () => {
    let writes = 0
    const bus = plane((method) =>
      method === 'fs.read' ? readResult('v1') : writeResult(writes++ === 0 ? 'v2' : 'v3'),
    )
    const session = {}
    const exec = execFor(session)

    await bus.read.execute(READ_ARGS, exec)
    await bus.write.execute(WRITE_ARGS, exec)
    expect(bus.calls.at(-1)?.params.precondition).toEqual({ kind: 'version', version: 'v1' })

    // The write's own version is the observation the next write compares to.
    await bus.write.execute(WRITE_ARGS, exec)
    expect(bus.calls.at(-1)?.params.precondition).toEqual({ kind: 'version', version: 'v2' })
  })

  it('turns a confirmed missing read into a guarded create', async () => {
    const bus = plane((method) => {
      if (method === 'fs.read') {
        throw new SigilError('path_invalid', 'path_invalid: no such file on this node', {
          data: { reason: 'not_found', path: '/home/zero/doc.md' },
        })
      }
      return writeResult('v1')
    })
    const session = {}
    const exec = execFor(session)

    await expect(bus.read.execute(READ_ARGS, exec)).rejects.toMatchObject({ code: 'path_invalid' })
    await bus.write.execute(WRITE_ARGS, exec)
    // Absence is an observation: the write is guarded as a create.
    expect(preconditionOf(bus)).toEqual({ kind: 'absent' })
  })

  it('keys observations by the agent session', async () => {
    const bus = plane((method) => (method === 'fs.read' ? readResult('v1') : writeResult('v2')))
    await bus.read.execute(READ_ARGS, execFor({}, 'agent-1'))

    // Another session never saw this file, so its write is a create attempt
    // rather than a replacement at someone else's version.
    await bus.write.execute(WRITE_ARGS, execFor({}, 'agent-2'))
    expect(preconditionOf(bus)).toEqual({ kind: 'absent' })
  })

  it('treats another spelling of one file as an unseen target', async () => {
    const bus = plane((method) => (method === 'fs.read' ? readResult('v1') : writeResult('v2')))
    const session = {}
    const exec = execFor(session)

    await bus.read.execute(READ_ARGS, exec)
    // No stat round-trip and no canonicalization: the alias is its own key, so
    // the conservative create guard applies and the node refuses an existing
    // target rather than a silent overwrite happening here.
    await bus.write.execute(
      { file_path: 'res://fs/alpha/abs/home/../home/zero/doc.md', content: 'x' },
      exec,
    )
    expect(preconditionOf(bus)).toEqual({ kind: 'absent' })
    expect(bus.calls.at(-1)?.params.path).toBe('/home/../home/zero/doc.md')
  })

  it('records nothing for a read that timed out or was denied', async () => {
    const bus = plane((method) => {
      if (method !== 'fs.read') return writeResult('v1')
      throw new SigilError('timeout', 'fs.read did not answer within 30000ms')
    })
    const exec = execFor({})
    await expect(bus.read.execute(READ_ARGS, exec)).rejects.toMatchObject({ code: 'timeout' })
    await bus.write.execute(WRITE_ARGS, exec)
    expect(preconditionOf(bus)).toEqual({ kind: 'absent' })

    const denied = plane((method) => {
      if (method !== 'fs.read') return writeResult('v1')
      throw new SigilError('path_denied', 'path_denied: /home is outside deny_roots')
    })
    await expect(denied.read.execute(READ_ARGS, exec)).rejects.toMatchObject({
      code: 'path_denied',
    })
    await denied.write.execute(WRITE_ARGS, exec)
    expect(preconditionOf(denied)).toEqual({ kind: 'absent' })
  })

  it('sends no precondition at all when no policy is composed', async () => {
    const bus = plane(() => writeResult('v1'), { policy: false })
    const exec = execFor({})

    await bus.write.execute(WRITE_ARGS, exec)
    expect(bus.calls.at(-1)?.params).toEqual({
      path: '/home/zero/doc.md',
      content: 'alpha\n',
    })
  })
})

describe('remote edit inside the observation policy', () => {
  it('refuses an unread file before the node hears anything', async () => {
    const bus = plane(() => ({
      path: '/home/zero/doc.md',
      version: 'v2',
      replacements: 1,
      before: 'alpha',
      after: 'beta',
    }))

    await expect(bus.edit.execute(EDIT_ARGS, execFor({}))).rejects.toMatchObject({
      code: 'FS_NOT_OBSERVED',
    })
    expect(bus.calls).toHaveLength(0)
  })

  it('guards an edit with the version the read observed', async () => {
    const bus = plane((method) =>
      method === 'fs.read'
        ? readResult('v1')
        : {
            path: '/home/zero/doc.md',
            version: 'v2',
            replacements: 1,
            before: 'alpha',
            after: 'beta',
          },
    )
    const exec = execFor({})

    await bus.read.execute(READ_ARGS, exec)
    await bus.edit.execute(EDIT_ARGS, exec)
    const [call] = bus.calls.slice(-1)
    expect(call?.params).toEqual({
      path: '/home/zero/doc.md',
      old_string: 'alpha',
      new_string: 'alpha\n',
      replace_all: false,
      precondition: { kind: 'version', version: 'v1' },
    })

    // The edit's new version is the guard for the next edit.
    await bus.edit.execute(EDIT_ARGS, exec)
    expect(bus.calls.at(-1)?.params.precondition).toEqual({ kind: 'version', version: 'v2' })
  })

  it('refuses to edit a confirmed missing file', async () => {
    const bus = plane((method) => {
      if (method !== 'fs.read') return {}
      throw new SigilError('path_invalid', 'path_invalid: no such file', {
        data: { reason: 'not_found', path: '/home/zero/doc.md' },
      })
    })
    const exec = execFor({})

    await expect(bus.read.execute(READ_ARGS, exec)).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(bus.edit.execute(EDIT_ARGS, exec)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    expect(bus.calls.filter((call) => call.method === 'fs.edit')).toHaveLength(0)
  })

  it('sends no guard when no policy is composed', async () => {
    const bus = plane(
      () => ({
        path: '/home/zero/doc.md',
        version: 'v1',
        replacements: 1,
        before: 'a',
        after: 'b',
      }),
      { policy: false },
    )
    await bus.edit.execute(EDIT_ARGS, execFor({}))
    expect(bus.calls.at(-1)?.params).toEqual({
      path: '/home/zero/doc.md',
      old_string: 'alpha',
      new_string: 'alpha\n',
      replace_all: false,
    })
  })
})

describe('observations on the real event bus', () => {
  it('reports present with the node version and absent only for a missing path', async () => {
    const seen: Array<{ target: FsTarget; observation: FsObservation }> = []
    const bus = plane((method, params) => {
      if (params.path === '/home/zero/missing.md') {
        throw new SigilError('path_invalid', 'path_invalid: no such file', {
          data: { reason: 'not_found', path: '/home/zero/missing.md' },
        })
      }
      return method === 'fs.read' ? readResult('v1') : writeResult('v2')
    })
    bus.ctx.on('fs/observed', (target, observation) => {
      seen.push({ target, observation })
    })
    const exec = execFor({})

    await bus.read.execute(READ_ARGS, exec)
    await bus.write.execute(WRITE_ARGS, exec)
    await expect(
      bus.read.execute({ file_path: 'res://fs/alpha/abs/home/zero/missing.md' }, exec),
    ).rejects.toMatchObject({ code: 'path_invalid' })

    expect(seen.map((entry) => entry.observation)).toEqual([
      { kind: 'present', version: 'v1' },
      { kind: 'present', version: 'v2' },
      { kind: 'absent' },
    ])
    // The selector split and the node name stay out of the key: identity is the
    // stable node id plus the requested target-native path.
    expect(seen[0]?.target.targetKey).toBe('["node-1","/home/zero/doc.md"]')
    expect(seen[2]?.target.targetKey).toBe('["node-1","/home/zero/missing.md"]')
    expect(seen[2]?.target.displayPath).toBe('res://fs/alpha/abs/home/zero/missing.md')
  })

  it('reports a workspace request under its own key, never the absolute address', async () => {
    const seen: Array<{ target: FsTarget; observation: FsObservation }> = []
    const bus = plane((method) => (method === 'fs.read' ? readResult('v1') : writeResult('v2')))
    bus.ctx.on('fs/observed', (target, observation) => {
      seen.push({ target, observation })
    })
    const exec = execFor({})

    await bus.read.execute(READ_ARGS, exec)
    await bus.read.execute({ file_path: 'res://fs/alpha/ws/proj/doc.md' }, exec)

    // The two spellings are two observations even when they may name one file:
    // this side has not resolved either, and canonicalizing would let a read of
    // one authorize a write through the other.
    expect(seen.map((entry) => entry.target.targetKey)).toEqual([
      '["node-1","/home/zero/doc.md"]',
      '["node-1","ws","proj","doc.md"]',
    ])
    expect(seen[1]?.target.displayPath).toBe('res://fs/alpha/ws/proj/doc.md')
  })
})

describe('workspace observations inside the policy plane', () => {
  it('sends the workspace with the relative path and guards the edit it observed', async () => {
    const bus = plane((method) =>
      method === 'fs.read'
        ? readResult('v1')
        : {
            path: '/home/zero/proj/doc.md',
            version: 'v2',
            replacements: 1,
            before: 'alpha',
            after: 'alpha\n',
          },
    )
    const exec = execFor({})
    const readArgs = { file_path: 'res://fs/alpha/ws/proj/doc.md' }

    await bus.read.execute(readArgs, exec)
    expect(bus.calls[0]?.method).toBe('fs.read')
    expect(bus.calls[0]?.params).toEqual({
      path: 'doc.md',
      workspace: 'proj',
      offset: 1,
      limit: 2000,
    })

    await bus.edit.execute(
      { file_path: 'res://fs/alpha/ws/proj/doc.md', old_string: 'alpha', new_string: 'alpha\n' },
      exec,
    )
    expect(bus.calls.at(-1)?.params).toEqual({
      path: 'doc.md',
      workspace: 'proj',
      old_string: 'alpha',
      new_string: 'alpha\n',
      replace_all: false,
      precondition: { kind: 'version', version: 'v1' },
    })
  })

  it('does not let a workspace read authorize an absolute edit of the same file', async () => {
    const bus = plane((method) =>
      method === 'fs.read'
        ? readResult('v1')
        : {
            path: '/home/zero/doc.md',
            version: 'v2',
            replacements: 1,
            before: 'alpha',
            after: 'alpha\n',
          },
    )
    const exec = execFor({})

    await bus.read.execute({ file_path: 'res://fs/alpha/ws/proj/doc.md' }, exec)
    // A different form is a different key, so the policy refuses the edit before
    // the node hears anything: an unobserved file is never overwritten.
    await expect(bus.edit.execute(EDIT_ARGS, exec)).rejects.toMatchObject({
      code: 'FS_NOT_OBSERVED',
    })
    expect(bus.calls.filter((call) => call.method === 'fs.edit')).toHaveLength(0)
  })

  it('treats two spellings of a workspace path as two observations', async () => {
    const bus = plane((method) =>
      method === 'fs.read'
        ? readResult('v1', 'proj')
        : {
            path: '/home/zero/doc.md',
            version: 'v2',
            replacements: 1,
            before: 'alpha',
            after: 'alpha\n',
          },
    )
    const exec = execFor({})

    await bus.read.execute({ file_path: 'res://fs/alpha/ws/proj/doc.md' }, exec)
    await expect(
      bus.edit.execute(
        { file_path: 'res://fs/alpha/ws/proj/./doc.md', old_string: 'alpha', new_string: 'b' },
        exec,
      ),
    ).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
    expect(bus.calls.filter((call) => call.method === 'fs.edit')).toHaveLength(0)
  })
})

describe('remote filesystem grants', () => {
  it('sends the granted roots on read, write and edit', async () => {
    const bus = plane((method) =>
      method === 'fs.read'
        ? readResult('v1')
        : method === 'fs.write'
          ? writeResult('v2')
          : {
              path: '/home/zero/doc.md',
              version: 'v3',
              replacements: 1,
              before: 'alpha\n',
              after: 'alpha',
            },
    )
    const exec = execFor({})

    await bus.read.execute(READ_ARGS, exec)
    await bus.write.execute(WRITE_ARGS, exec)
    await bus.edit.execute(EDIT_ARGS, exec)
    // A workspace-relative path cannot be checked lexically here, so every call
    // states the roots and lets the node canonicalize the target.
    expect(bus.calls.map((call) => call.grantRoots)).toEqual([['/'], ['/'], ['/']])
  })

  it('refuses an ungranted Agent before the intent waterfall or the wire', async () => {
    const bus = plane(() => writeResult('v1'), { policy: false, grants: {} })
    let asked = 0
    bus.ctx.on(
      'fs/write-intent',
      (
        _target: FsTarget,
        _actor: object | undefined,
        next: () => Promise<FsWriteIntent | undefined>,
      ) => {
        asked += 1
        return next()
      },
    )

    await expect(bus.write.execute(WRITE_ARGS, execFor({}))).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    // The policy plane is never consulted and the node never hears about it.
    expect(asked).toBe(0)
    expect(bus.calls).toEqual([])
  })
})
