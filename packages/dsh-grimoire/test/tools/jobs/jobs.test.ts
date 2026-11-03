/**
 * The remote job tools as the model meets them.
 *
 * The node here is a stub link, so every assertion is about the request this
 * side builds and the value it returns: which method, raw job id, and cursor
 * travel on the wire, when a wait budget is sent and how it is bounded, how a
 * job snapshot's snake_case wire spelling becomes the native camelCase value,
 * and how the node's own failure codes pass through. Two properties matter more
 * than any single call and are tested directly:
 *
 * - the model-facing id carries its node (`alpha:bash-…`) while the wire keeps
 *   the raw node id, so routing survives a dsh restart without a process map;
 * - cursors are per agent, so two agents reading one shared job each see the
 *   whole stream, and a disposed agent leaves no cursor behind for an id that
 *   is later reused.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SigilError, type Request, type WeavedToSigil, NodeRegistry } from 'sigil'
import type { GrantTable } from '#src/grant'
import { externalJobId, parseJobAddress } from '#src/tools/jobs/id'
import {
  createJobTools,
  JobCursors,
  renderJobDelta,
  type JobKillValue,
  type JobOutputValue,
  type PublicJob,
} from '#src/tools/jobs/tool'
import type { RemoteLink } from '#src/tools/remote'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

/** One recorded request, as the stub node received it. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly deadlineMs: number
  readonly agent: string | undefined
}

/** The plane one test runs against: registry, cursors, and a stub link. */
interface Plane {
  readonly tool: (name: string) => ToolDefinition
  readonly calls: Call[]
  readonly registry: NodeRegistry
  readonly link: RemoteLink
}

/** Admit one online node under the given identity. */
function admit(registry: NodeRegistry, nodeId: string, name: string): void {
  registry.admit(
    {
      node_id: nodeId,
      name,
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    new Date('2026-10-30T00:00:00.000Z'),
  )
}

/**
 * The broad grant these unit planes use: every node they admit, root `/`.
 * @param names - registry names the test may address.
 * @returns a table the default subject can use.
 */
function grantsFor(...names: string[]): GrantTable {
  return { default: { nodes: names.map((name) => ({ name, roots: ['/'] })) } }
}

/**
 * Build one plane over one node.
 * @param answer - what the stub node returns for one request, or the error it
 *   throws.
 * @param nodeName - registry name of the single admitted node.
 */
function plane(
  answer: (method: string, params: Record<string, unknown>) => unknown,
  nodeName = 'alpha',
): Plane {
  const registry = new NodeRegistry()
  admit(registry, 'node-1', nodeName)
  const calls: Call[] = []
  const link: RemoteLink = {
    async request<Result>(
      method: string,
      params: unknown,
      options: { readonly deadlineMs: number; readonly agent?: string },
    ): Promise<Result> {
      const record =
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      calls.push({ method, params: record, deadlineMs: options.deadlineMs, agent: options.agent })
      return answer(method, record) as Result
    },
  }
  const tools = createJobTools({
    registry,
    linkFor: (nodeId) => (nodeId === 'node-1' ? link : undefined),
    cursors: new JobCursors(),
    grants: grantsFor(nodeName),
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return {
    tool: (name) => {
      const tool = byName.get(name)
      if (tool === undefined) throw new Error(`no job tool named ${name}`)
      return tool
    },
    calls,
    registry,
    link,
  }
}

/** An execution belonging to one agent; the empty id stands for no agent. */
function execFor(agentId: string | undefined = 'agent-1'): ToolRunContext {
  return {
    signal: new AbortController().signal,
    ...(agentId === undefined ? {} : { agent: { id: agentId } }),
  } as unknown as ToolRunContext
}

/** One wire job snapshot, as the node spells it. */
function wireJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RAW_JOB_ID,
    kind: 'bash',
    label: 'run the tests',
    status: 'running',
    started_at: 1_700_000_000_000,
    ...overrides,
  }
}

/** One successful `job.output` answer. */
function outputAnswer(
  chunks: Array<{ seq: number; channel: 'stdout' | 'stderr'; text: string }> = [],
  options: {
    readonly next?: number
    readonly lossy?: boolean
    readonly job?: Record<string, unknown>
  } = {},
): unknown {
  return {
    job: wireJob(options.job),
    chunks,
    next_seq: options.next ?? (chunks.at(-1)?.seq ?? -1) + 1,
    lossy: options.lossy ?? false,
  }
}

/** The raw id the node issues and understands. */
const RAW_JOB_ID = 'bash-0123456789abcdef'
/** The model-visible id: node alias plus the raw id. */
const JOB_ID = externalJobId('alpha', RAW_JOB_ID)

/** Real plugin hosts started by the lifecycle tests; closed after each test. */
const hosts: PluginHost[] = []
/** Real fake-node sockets connected by the lifecycle tests; closed after each test. */
const nodes: FakeNode[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('external job ids', () => {
  it('round-trips a node alias and its raw id', () => {
    expect(externalJobId('alpha', RAW_JOB_ID)).toBe('alpha:bash-0123456789abcdef')
    expect(parseJobAddress(JOB_ID)).toEqual({ node: 'alpha', jobId: RAW_JOB_ID })
  })

  it('refuses an id without a node prefix', () => {
    expect(() => parseJobAddress(RAW_JOB_ID)).toThrow(/<node>:<job-id>/u)
    expect(() => parseJobAddress(':bash-0123456789abcdef')).toThrow()
    expect(() => parseJobAddress('alpha:')).toThrow()
  })
})

describe('job cursors', () => {
  it('drops one agent family on disposal and keeps the others', () => {
    const cursors = new JobCursors()
    cursors.advance('agent-a', JOB_ID, 4)
    cursors.advance('agent-a', 'alpha:bash-ffffffffffffffff', 2)
    cursors.advance('agent-b', JOB_ID, 7)

    expect(cursors.forget('agent-a')).toBe(true)
    expect(cursors.cursorFor('agent-a', JOB_ID)).toBeUndefined()
    expect(cursors.cursorFor('agent-a', 'alpha:bash-ffffffffffffffff')).toBeUndefined()
    // A live agent's position is its own and survives a sibling's disposal.
    expect(cursors.cursorFor('agent-b', JOB_ID)).toBe(7)
    // Nothing of the disposed family is retained, so a second disposal has
    // nothing left to drop.
    expect(cursors.forget('agent-a')).toBe(false)
  })
})

describe('snapshots from a clock that stepped backwards', () => {
  // The node's wall clock moved back between the start and the finish. The job
  // is real and still listed by the node; only the two readings disagree.
  const rolledBack = {
    status: 'completed',
    started_at: 1_700_000_010_000,
    finished_at: 1_700_000_000_000,
  }

  it('reads the output and reports both instants as the node sent them', async () => {
    const bus = plane(() => outputAnswer([], { next: 0, job: wireJob(rolledBack) }))
    const value = (await bus
      .tool('job_output')
      .execute({ job_id: JOB_ID }, execFor())) as JobOutputValue
    expect(value.job.status).toBe('completed')
    expect(value.job.startedAt).toBe(1_700_000_010_000)
    expect(value.job.finishedAt).toBe(1_700_000_000_000)
  })

  it('lists and kills it instead of failing the call', async () => {
    const listed = plane(() => ({ jobs: [wireJob(rolledBack)] }))
    const jobs = (await listed.tool('job_list').execute({}, execFor())) as PublicJob[]
    expect(jobs).toEqual([
      {
        id: JOB_ID,
        kind: 'bash',
        label: 'run the tests',
        status: 'completed',
        startedAt: 1_700_000_010_000,
        finishedAt: 1_700_000_000_000,
      },
    ])

    const killed = plane(() => ({ outcome: 'already-finished', job: wireJob(rolledBack) }))
    const value = (await killed
      .tool('job_kill')
      .execute({ job_id: JOB_ID }, execFor())) as JobKillValue
    expect(value.outcome).toBe('already-finished')
    expect(value.job.startedAt).toBe(1_700_000_010_000)
    expect(value.job.finishedAt).toBe(1_700_000_000_000)
  })
})

describe('job_output', () => {
  it('routes by the id prefix, sends the raw id, and continues from its cursor', async () => {
    let reads = 0
    const bus = plane(() => {
      reads += 1
      return reads === 1
        ? outputAnswer([{ seq: 0, channel: 'stdout', text: 'alpha\n' }], { next: 1 })
        : outputAnswer([{ seq: 1, channel: 'stdout', text: 'beta\n' }], { next: 2 })
    })
    const exec = execFor('agent-1')

    const first = (await bus.tool('job_output').execute({ job_id: JOB_ID }, exec)) as JobOutputValue
    expect(first).toEqual({
      text: 'alpha\n',
      job: {
        id: JOB_ID,
        kind: 'bash',
        label: 'run the tests',
        status: 'running',
        startedAt: 1_700_000_000_000,
      },
    })
    expect(bus.calls[0]?.method).toBe('job.output')
    // The wire never sees the alias.
    expect(bus.calls[0]?.params).toEqual({ job_id: RAW_JOB_ID })
    expect(bus.calls[0]?.agent).toBe('agent-1')
    expect(bus.calls[0]?.deadlineMs).toBe(15_000)

    const second = (await bus
      .tool('job_output')
      .execute({ job_id: JOB_ID }, exec)) as JobOutputValue
    expect(bus.calls[1]?.params).toEqual({ job_id: RAW_JOB_ID, from_seq: 1 })
    expect(second.text).toBe('beta\n')
  })

  it('keeps one cursor per agent so two readers each see the whole stream', async () => {
    const bus = plane(() =>
      outputAnswer([{ seq: 0, channel: 'stdout', text: 'shared\n' }], { next: 1 }),
    )
    const tool = bus.tool('job_output')

    await tool.execute({ job_id: JOB_ID }, execFor('agent-a'))
    await tool.execute({ job_id: JOB_ID }, execFor('agent-b'))
    await tool.execute({ job_id: JOB_ID }, execFor('agent-a'))

    // Both first reads are cursor-free; agent-a's second read continues at 1.
    expect(bus.calls.map((call) => call.params.from_seq)).toEqual([undefined, undefined, 1])
    expect(bus.calls.map((call) => call.agent)).toEqual(['agent-a', 'agent-b', 'agent-a'])
  })

  it('sends the native default wait, a requested timeout, and clamps to the cap', async () => {
    const bus = plane(() => outputAnswer([], { next: 0 }))
    const tool = bus.tool('job_output')

    await tool.execute({ job_id: JOB_ID, wait: true }, execFor())
    await tool.execute({ job_id: JOB_ID, wait: true, timeout_ms: 5_000 }, execFor())
    await tool.execute({ job_id: JOB_ID, wait: true, timeout_ms: 900_000 }, execFor())
    await tool.execute({ job_id: JOB_ID, wait: false, timeout_ms: 5_000 }, execFor())

    expect(bus.calls.map((call) => call.params.wait_ms)).toEqual([
      30_000,
      5_000,
      600_000,
      undefined,
    ])
    // The wait budget extends the transport deadline, so a waiting read is not
    // cut off before the node's own wait expires.
    expect(bus.calls[0]?.deadlineMs).toBe(15_000 + 30_000)
  })

  it('renders stderr separately and names a lossy read', async () => {
    const bus = plane(() =>
      outputAnswer(
        [
          { seq: 0, channel: 'stdout', text: 'out' },
          { seq: 1, channel: 'stderr', text: 'boom' },
        ],
        { next: 2, lossy: true },
      ),
    )
    const value = (await bus
      .tool('job_output')
      .execute({ job_id: JOB_ID }, execFor())) as JobOutputValue
    expect(value.text).toContain('out\n[stderr]\nboom')
    expect(value.text).toContain('some output was dropped by the node')
    expect(renderJobDelta([], true)).toContain('some output was dropped by the node')
  })

  it('refuses a repeated sequence number and a next_seq behind a chunk', async () => {
    const repeated = plane(() =>
      outputAnswer([
        { seq: 0, channel: 'stdout', text: 'a' },
        { seq: 0, channel: 'stdout', text: 'b' },
      ]),
    )
    await expect(
      repeated.tool('job_output').execute({ job_id: JOB_ID }, execFor()),
    ).rejects.toMatchObject({ code: 'bad_frame' })

    const behind = plane(() =>
      outputAnswer([{ seq: 3, channel: 'stdout', text: 'a' }], { next: 3 }),
    )
    await expect(
      behind.tool('job_output').execute({ job_id: JOB_ID }, execFor()),
    ).rejects.toMatchObject({ code: 'bad_frame' })
  })

  it('refuses an answer that describes a different job', async () => {
    const bus = plane(() => outputAnswer([], { job: wireJob({ id: 'bash-ffffffffffffffff' }) }))
    await expect(
      bus.tool('job_output').execute({ job_id: JOB_ID }, execFor()),
    ).rejects.toMatchObject({ code: 'bad_frame' })
  })

  it('fails as bad_frame without a prefix and node_unknown for an unregistered alias', async () => {
    const bus = plane(() => outputAnswer())
    await expect(
      bus.tool('job_output').execute({ job_id: RAW_JOB_ID }, execFor()),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(
      bus.tool('job_output').execute({ job_id: `ghost:${RAW_JOB_ID}` }, execFor()),
    ).rejects.toMatchObject({ code: 'node_unknown' })
    expect(bus.calls).toHaveLength(0)
  })

  it('reports an offline node as node_offline', async () => {
    const registry = new NodeRegistry()
    const admitted = registry.admit(
      {
        node_id: 'node-1',
        name: 'alpha',
        os: 'linux',
        arch: 'x86_64',
        capabilities: [],
        shells: {},
        description: '',
      },
      new Date('2026-10-30T00:00:00.000Z'),
    )
    if (!admitted.ok) throw new Error('admission failed')
    registry.markOffline('node-1', admitted.generation, new Date('2026-10-30T00:01:00.000Z'))
    const tool = createJobTools({
      registry,
      linkFor: () => undefined,
      cursors: new JobCursors(),
      grants: grantsFor('alpha'),
    }).find((definition) => definition.name === 'job_output')
    if (tool === undefined) throw new Error('no job_output tool')
    await expect(tool.execute({ job_id: JOB_ID }, execFor())).rejects.toMatchObject({
      code: 'node_offline',
    })
  })

  it('keeps the node failure code', async () => {
    const bus = plane(() => {
      throw new SigilError('gone', 'job unknown', { data: { reason: 'job_unknown' } })
    })
    await expect(
      bus.tool('job_output').execute({ job_id: JOB_ID }, execFor()),
    ).rejects.toMatchObject({ code: 'gone' })
  })
})

describe('job_list', () => {
  it('prefixes every id with its node and sorts deterministically', async () => {
    const registry = new NodeRegistry()
    admit(registry, 'node-1', 'alpha')
    admit(registry, 'node-2', 'beta')
    const calls: string[] = []
    const linkFor = (nodeId: string): RemoteLink => ({
      async request<Result>(method: string): Promise<Result> {
        calls.push(`${nodeId}:${method}`)
        return {
          jobs: [
            nodeId === 'node-1'
              ? wireJob({ id: 'bash-0000000000000001', started_at: 20 })
              : wireJob({ id: 'pwsh-0000000000000002', kind: 'pwsh', started_at: 10 }),
          ],
        } as Result
      },
    })
    const tools = new Map(
      createJobTools({
        registry,
        linkFor,
        cursors: new JobCursors(),
        grants: grantsFor('alpha', 'beta'),
      }).map((tool) => [tool.name, tool]),
    )
    const list = tools.get('job_list')
    if (list === undefined) throw new Error('no job_list tool')

    const jobs = (await list.execute({}, execFor())) as PublicJob[]
    expect(calls).toEqual(['node-1:job.list', 'node-2:job.list'])
    expect(jobs.map((job) => [job.id, job.startedAt])).toEqual([
      ['beta:pwsh-0000000000000002', 10],
      ['alpha:bash-0000000000000001', 20],
    ])
    expect(list.output.render({}, jobs as never)).toEqual([
      {
        type: 'text',
        text:
          'beta:pwsh-0000000000000002 [pwsh] running — run the tests\n' +
          'alpha:bash-0000000000000001 [bash] running — run the tests',
      },
    ])
  })

  it('does not list or address nodes outside the grant', async () => {
    const registry = new NodeRegistry()
    admit(registry, 'node-1', 'alpha')
    admit(registry, 'node-2', 'beta')
    const calls: string[] = []
    const linkFor = (nodeId: string): RemoteLink => ({
      async request<Result>(method: string): Promise<Result> {
        calls.push(`${nodeId}:${method}`)
        return { jobs: [wireJob()] } as Result
      },
    })
    const tools = new Map(
      createJobTools({
        registry,
        linkFor,
        cursors: new JobCursors(),
        grants: { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } },
      }).map((tool) => [tool.name, tool]),
    )
    const list = tools.get('job_list')
    const output = tools.get('job_output')
    if (list === undefined || output === undefined) throw new Error('job tools missing')

    const jobs = (await list.execute({}, execFor())) as PublicJob[]
    expect(jobs.map((job) => job.id)).toEqual([JOB_ID])
    expect(calls).toEqual(['node-1:job.list'])
    await expect(
      output.execute({ job_id: externalJobId('beta', RAW_JOB_ID) }, execFor()),
    ).rejects.toMatchObject({ code: 'grant_denied' })
    expect(calls).toEqual(['node-1:job.list'])
  })

  it('fails rather than silently omitting an online node that errors', async () => {
    const registry = new NodeRegistry()
    admit(registry, 'node-1', 'alpha')
    admit(registry, 'node-2', 'beta')
    const linkFor = (nodeId: string): RemoteLink => ({
      async request<Result>(): Promise<Result> {
        if (nodeId === 'node-1') throw new SigilError('timeout', 'no answer')
        return { jobs: [wireJob()] } as Result
      },
    })
    const list = createJobTools({
      registry,
      linkFor,
      cursors: new JobCursors(),
      grants: grantsFor('alpha', 'beta'),
    }).find((definition) => definition.name === 'job_list')
    if (list === undefined) throw new Error('no job_list tool')
    await expect(list.execute({}, execFor())).rejects.toMatchObject({ code: 'timeout' })
  })
})

describe('job_kill', () => {
  it('forwards the raw id and reason, then returns the prefixed snapshot', async () => {
    const bus = plane(() => ({
      outcome: 'cancellation-requested',
      job: wireJob({ status: 'stopping', detail: 'stopping by request' }),
    }))
    const value = (await bus
      .tool('job_kill')
      .execute({ job_id: JOB_ID, reason: 'not needed' }, execFor())) as JobKillValue
    expect(bus.calls[0]?.method).toBe('job.kill')
    expect(bus.calls[0]?.params).toEqual({ job_id: RAW_JOB_ID, reason: 'not needed' })
    expect(value).toEqual({
      outcome: 'cancellation-requested',
      job: {
        id: JOB_ID,
        kind: 'bash',
        label: 'run the tests',
        status: 'stopping',
        detail: 'stopping by request',
        startedAt: 1_700_000_000_000,
      },
    })
  })

  it('reports an already finished job without failing', async () => {
    const bus = plane(() => ({
      outcome: 'already-finished',
      job: wireJob({ status: 'completed', finished_at: 1_700_000_001_000 }),
    }))
    const value = (await bus
      .tool('job_kill')
      .execute({ job_id: JOB_ID }, execFor())) as JobKillValue
    expect(value.outcome).toBe('already-finished')
    expect(value.job.id).toBe(JOB_ID)
    expect(value.job.finishedAt).toBe(1_700_000_001_000)
  })
})

describe('job cursors across an agent lifecycle', () => {
  /** Start the plugin with one node that answers every read with one chunk. */
  async function serveWithNode(): Promise<{ host: PluginHost; node: FakeNode }> {
    const keys = keypair()
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    const holder: { node?: FakeNode } = {}
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request: Request) => {
        const frame: WeavedToSigil = {
          type: 'response',
          id: request.id,
          ok: true,
          result: {
            job: wireJob({ status: 'completed', finished_at: 1_700_000_001_000 }),
            chunks: [{ seq: 0, channel: 'stdout', text: 'built\n' }],
            next_seq: 1,
            lossy: false,
          },
        }
        holder.node?.send(frame)
      },
    })
    holder.node = node
    nodes.push(node)
    await node.welcome
    return { host, node }
  }

  it('gives a new agent under a reused id its own cursor', async () => {
    const { host, node } = await serveWithNode()

    const first = host.createAgent('agent-1')
    const read = host.tool(first.id, 'job_output')
    if (read === undefined) throw new Error('the agent scope has no job_output tool')
    await read.execute({ job_id: JOB_ID }, execFor('agent-1'))
    await read.execute({ job_id: JOB_ID }, execFor('agent-1'))
    expect(node.requests.map((request) => request.params)).toEqual([
      { job_id: RAW_JOB_ID },
      { job_id: RAW_JOB_ID, from_seq: 1 },
    ])

    // Disposal ends the reader, not just its tools: the id is handed to a new
    // agent, whose first read starts at the first chunk instead of resuming a
    // position it never reached.
    host.disposeAgent('agent-1')
    const reused = host.createAgent('agent-1')
    const again = host.tool(reused.id, 'job_output')
    if (again === undefined) throw new Error('the reused agent scope has no job_output tool')
    await again.execute({ job_id: JOB_ID }, execFor('agent-1'))
    expect(node.requests.at(-1)?.params).toEqual({ job_id: RAW_JOB_ID })
  })

  it('keeps a live agent position when a sibling is disposed', async () => {
    const { host, node } = await serveWithNode()

    const one = host.createAgent('agent-1')
    const two = host.createAgent('agent-2')
    const firstRead = host.tool(one.id, 'job_output')
    const secondRead = host.tool(two.id, 'job_output')
    if (firstRead === undefined || secondRead === undefined) {
      throw new Error('the agent scopes have no job_output tool')
    }

    await firstRead.execute({ job_id: JOB_ID }, execFor('agent-1'))
    await secondRead.execute({ job_id: JOB_ID }, execFor('agent-2'))
    host.disposeAgent('agent-2')
    await firstRead.execute({ job_id: JOB_ID }, execFor('agent-1'))

    expect(node.requests.map((request) => request.params)).toEqual([
      { job_id: RAW_JOB_ID },
      { job_id: RAW_JOB_ID },
      { job_id: RAW_JOB_ID, from_seq: 1 },
    ])
  })
})
