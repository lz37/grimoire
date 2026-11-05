/**
 * The pieces an approval test needs, without a whole plugin host.
 *
 * The fs tools and the `approvals` tool take their node, grants, event plane and
 * approval surface from their owner, so a test can hand them the narrowest
 * versions: one admitted node whose link is a recording stub, a grant rooted at
 * `/`, an event plane with no listeners, and a surface that records what it
 * would have injected. Nothing here talks to a socket, and no test needs one to
 * prove what crossed the wire.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { NodeRegistry, SigilError, type LinkRequestOptions } from 'sigil'
import { ApprovalQueue, type ApprovalRequestRecord, type NodeFsApply } from '#src/approval/queue'
import type {
  ApprovalSeamRequest,
  ApprovalServiceLike,
  ApprovalSurface,
} from '#src/approval/request'
import type { GrantSubject, GrantTable } from '#src/grant'
import type { RemoteLink } from '#src/tools/remote'

/** The node every approval test connects. */
export const NODE = 'alpha'

/** That node's identity, the first half of every target key. */
export const NODE_ID = 'node-1'

/** A target-native path the tests address. */
export const TARGET = '/srv/app/config.json'

/** The address the model writes for {@link TARGET}. */
export const DISPLAY = `res://fs/${NODE}/abs/srv/app/config.json`

/** The broad grant these tests run under. */
export const GRANT: GrantTable = {
  default: { nodes: [{ name: NODE, roots: ['/'], capabilities: ['lsp'] }] },
}

/** The root agent whose conversation can answer for a parked request. */
export const MAIN: GrantSubject = { id: 'main-1' }

/** A subagent delegated by {@link MAIN}. */
export const SUBAGENT: GrantSubject = {
  id: 'sub-1',
  parentAgent: MAIN,
  session: { header: { origin: 'subagent', delegationDepth: 1, parentSession: MAIN.id } },
}

/** One request as the stub node received it. */
export interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly grantRoots?: readonly string[]
  readonly grantCapabilities?: readonly string[]
  readonly agent?: string
}

/** A recording link plus the calls it saw. */
export interface PlannedLink {
  readonly link: RemoteLink
  readonly calls: Call[]
}

/**
 * Build one recording link.
 * @param answer - what the stub node does with each request; throwing is a wire failure.
 */
export function nodeLink(answer: (call: Call) => unknown): PlannedLink {
  const calls: Call[] = []
  const link: RemoteLink = {
    async request<Result>(
      method: string,
      params: unknown,
      options: LinkRequestOptions,
    ): Promise<Result> {
      const recorded: Call = {
        method,
        params:
          typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {},
        ...(options.grantRoots === undefined ? {} : { grantRoots: options.grantRoots }),
        ...(options.grantCapabilities === undefined
          ? {}
          : { grantCapabilities: options.grantCapabilities }),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      }
      calls.push(recorded)
      return answer(recorded) as Result
    },
  }
  return { link, calls }
}

/** One successful `fs.stat` answer for {@link TARGET}. */
export function statResult(version = 'v1'): unknown {
  return { path: TARGET, kind: 'file', size: 4, version, mtime_ms: 1_700_000_000_000 }
}

/**
 * Build one recording link that answers `fs.stat` and delegates everything else.
 *
 * A protected change now binds itself to an observed version before anyone is
 * asked, so every approval test's node has to answer the stat the way a real
 * node would: with the version the target currently has.
 *
 * @param answer - what the stub node does with a non-stat request.
 * @param version - the version the stat reports.
 */
export function approvalNode(answer: (call: Call) => unknown, version = 'v1'): PlannedLink {
  return nodeLink((call) => (call.method === 'fs.stat' ? statResult(version) : answer(call)))
}

/** One registry holding exactly {@link NODE}. */
export function nodeRegistry(): NodeRegistry {
  const registry = new NodeRegistry()
  registry.admit(
    {
      node_id: NODE_ID,
      name: NODE,
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    new Date('2026-01-01T00:00:00.000Z'),
  )
  return registry
}

/** The narrow event plane a tool needs: no listeners, one fallback. */
export function contextWith(service?: ApprovalServiceLike, storage?: unknown): Context {
  return {
    get: (name: string) =>
      name === 'approval' ? service : name === 'storageDomain' ? storage : undefined,
    emit: () => undefined,
    waterfall: (_event: string, ...rest: readonly unknown[]) => {
      const fallback = rest.at(-1)
      return typeof fallback === 'function' ? Reflect.apply(fallback, undefined, []) : undefined
    },
  } as unknown as Context
}

/** One message a surface delivered. */
export interface Injected {
  readonly agentId: string
  readonly text: string
}

/** A seam that records its questions and answers with one outcome. */
export function seam(answer: string | (() => Promise<unknown>)): {
  readonly service: ApprovalServiceLike
  readonly requests: ApprovalSeamRequest[]
} {
  const requests: ApprovalSeamRequest[] = []
  return {
    requests,
    service: {
      request: async (request) => {
        requests.push(request)
        if (typeof answer === 'function') return answer()
        return answer
      },
    },
  }
}

/** A queue, a surface and everything it delivered. */
export class TestApproval {
  readonly queue = new ApprovalQueue()
  readonly injected: Injected[] = []
  readonly surface: ApprovalSurface

  constructor(service?: ApprovalServiceLike, promptMs = 10_000, storage?: unknown) {
    this.surface = {
      queue: this.queue,
      promptMs,
      ctx: contextWith(service, storage),
      inject: (agentId, text) => {
        this.injected.push({ agentId, text })
        return true
      },
    }
  }
}

/** The deps one `write`/`edit`/`delete` needs, wired to one link. */
export function mutationDeps(
  planned: PlannedLink,
  ctx: Context,
  approval?: ApprovalSurface,
): {
  readonly registry: NodeRegistry
  readonly linkFor: (nodeId: string) => RemoteLink | undefined
  readonly grants: GrantTable
  readonly ctx: Context
  readonly approval?: ApprovalSurface
} {
  return {
    registry: nodeRegistry(),
    linkFor: (nodeId: string) => (nodeId === NODE_ID ? planned.link : undefined),
    grants: GRANT,
    ctx,
    ...(approval === undefined ? {} : { approval }),
  }
}

/** One execution carrying an agent identity, or none at all. */
export function execFor(agent?: GrantSubject, signal?: AbortSignal): ToolRunContext {
  return {
    signal: signal ?? new AbortController().signal,
    ...(agent === undefined ? {} : { agent }),
  } as unknown as ToolRunContext
}

/**
 * The node's protected-configuration refusal, with an optional planned preview.
 * @param displayPath - the message subject.
 * @param preview - the node's planned scope, when it sent one.
 * @param canonical - the canonical path the node resolved, when it names one.
 */
export function protectedRefusal(
  displayPath: string,
  preview?: unknown,
  canonical?: string,
): SigilError {
  return new SigilError('path_denied', `${displayPath} is protected configuration`, {
    data: {
      reason: 'protected_config',
      ...(canonical === undefined ? {} : { path: canonical }),
      ...(preview === undefined ? {} : { preview }),
    },
  })
}

/**
 * The structured body of one failed call.
 *
 * A failure the plugin raises is always a `SigilError`, so this narrows instead
 * of casting: a test that gets anything else is testing the wrong path.
 *
 * @param error - the thrown value a test caught.
 * @returns its `data` body, still unknown.
 */
export function sigilData(error: unknown): unknown {
  if (!(error instanceof SigilError)) throw new Error(`expected a SigilError, got ${String(error)}`)
  return error.data
}

/**
 * The `requestId` of one approval failure.
 * @param error - the thrown value a test caught.
 * @returns the id the failure named.
 */
export function requestIdOf(error: unknown): string {
  const data = sigilData(error)
  if (typeof data !== 'object' || data === null) throw new Error('the failure has no data body')
  const value = Reflect.get(data, 'requestId')
  if (typeof value !== 'string') throw new Error('the failure names no request id')
  return value
}

/**
 * The node call one parked request would replay.
 *
 * A record carries one of two landing actions; a test asserting the wire call
 * has to say which one it expects, and a test that gets the other kind is testing
 * the wrong path.
 *
 * @param record - the parked request, when one was parked.
 * @returns its node call.
 */
export function nodeApplyOf(record: ApprovalRequestRecord | undefined): NodeFsApply {
  if (record === undefined) throw new Error('expected a pending request')
  if (record.apply.kind !== 'node-fs') throw new Error('expected a node-fs request')
  return record.apply
}

/** One successful `fs.write` answer. */
export function writeResult(content: string): unknown {
  return {
    path: TARGET,
    operation: 'updated',
    version: 'v2',
    before: 'old\n',
    after: content,
  }
}

/** One successful `fs.edit` answer. */
export function editResult(oldString: string, newString: string): unknown {
  return {
    path: TARGET,
    version: 'v3',
    replacements: 1,
    before: `# ${oldString}\n`,
    after: `# ${newString}\n`,
  }
}

/** One successful `fs.delete` answer. */
export function deleteResult(): unknown {
  return {
    path: TARGET,
    deleted: [{ path: TARGET, kind: 'file', bytes: 3 }],
    count: 1,
    failed: [],
  }
}
