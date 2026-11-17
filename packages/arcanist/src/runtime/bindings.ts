import { METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'

import type { WorkspaceInfo } from 'sigil'

import type { WorkspaceLocation } from '#arcanist/domain/target'
import type {
  NodeRegistryPort,
  RpcPort,
  WorkspaceCloseOptions,
  WorkspaceOpenOptions,
  WorkspaceSummary,
} from '#arcanist/ports/types'

/**
 * The one optional field a lease request adds for a real Agent.
 *
 * An absent Agent is native `anonymous`, which is a shared holder: a call
 * outside any Agent must not invent a name of its own for it.
 */
function agentOption(agent: string | undefined): { readonly agent?: string } {
  return agent === undefined ? {} : { agent }
}

/** One workspace root as the mirror remembers it. */
export interface WorkspaceCatalogEntry {
  /** Registry name of the node that reported the workspace. */
  readonly node: string
  /** Identity of the node at the time it reported the listing. */
  readonly nodeId: string
  /** Workspace name, unique within that node. */
  readonly name: string
  /** Canonical target-native root directory of the workspace. */
  readonly path: string
}

/** The half of a workspace descriptor a root needs. */
export type WorkspaceCatalogInfo = Pick<WorkspaceInfo, 'name' | 'path'>

/** One node's listing together with the identity that produced it. */
interface NodeWorkspaces {
  readonly nodeId: string
  readonly workspaces: Map<string, string>
}

/** One node's workspaces in name order, compared by code point, not by locale. */
function entriesOf(node: string, record: NodeWorkspaces): WorkspaceCatalogEntry[] {
  return [...record.workspaces.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, path]) => ({ node, nodeId: record.nodeId, name, path }))
}

/**
 * Mirror of every node's reported workspaces.
 *
 * The mirror is a synchronous projection of what each node last reported. A
 * request that needs a workspace root (path resolution, fan-out planning) reads
 * it without another round trip; the node remains the authority and the request
 * that follows carries the alias, not a path this side invented.
 *
 * The mirror is keyed by registry name but fenced by `node_id`: a reinstalled or
 * re-keyed machine never inherits the previous machine's workspaces or roots.
 * Liveness is deliberately absent — an offline node keeps its last listing,
 * because a fan-out should report it as skipped rather than pretend it vanished.
 */
export class WorkspaceCatalog {
  readonly #nodes = new Map<string, NodeWorkspaces>()

  /** Every remembered workspace, ordered by node name and then workspace name. */
  list(node?: string): WorkspaceCatalogEntry[] {
    if (node !== undefined) {
      const record = this.#nodes.get(node)
      return record === undefined ? [] : entriesOf(node, record)
    }
    return [...this.#nodes.keys()]
      .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .flatMap((name) => {
        const record = this.#nodes.get(name)
        return record === undefined ? [] : entriesOf(name, record)
      })
  }

  /** Record one workspace the node reports. */
  upsert(node: string, nodeId: string, info: WorkspaceCatalogInfo): void {
    const record = this.#record(node, nodeId)
    record.workspaces.set(info.name, info.path)
  }

  /** Replace one node's whole listing with the answer a node just gave. */
  replace(node: string, nodeId: string, infos: readonly WorkspaceCatalogInfo[]): void {
    const workspaces = new Map<string, string>()
    for (const info of infos) workspaces.set(info.name, info.path)
    this.#nodes.set(node, { nodeId, workspaces })
  }

  /** Forget one workspace, e.g. after a successful `workspace.close`. */
  remove(node: string, name: string): void {
    const record = this.#nodes.get(node)
    if (record === undefined) return
    record.workspaces.delete(name)
    if (record.workspaces.size === 0) this.#nodes.delete(node)
  }

  /**
   * Forget one workspace reported by exactly one node identity.
   *
   * A release answers with an identity, not an alias: the node may have been
   * renamed or replaced while the request was in flight, and an alias match
   * would let the old answer delete the new machine's entry.
   */
  removeByIdentity(nodeId: string, name: string): void {
    for (const [node, record] of this.#nodes) {
      if (record.nodeId !== nodeId) continue
      record.workspaces.delete(name)
      if (record.workspaces.size === 0) this.#nodes.delete(node)
    }
  }

  /** Drop everything a node reported, without recording a new listing. */
  clearNode(node: string): void {
    this.#nodes.delete(node)
  }

  /**
   * Where one workspace name lives, across every mirrored node.
   *
   * Workspace names are unique host-wide, so one name normally yields exactly
   * one node — offline bindings included, because the mirror is not a liveness
   * view. Several nodes reporting one name is a state the caller must refuse,
   * not a choice to make here.
   */
  locate(name: string): WorkspaceLocation {
    const matches: WorkspaceCatalogEntry[] = []
    for (const [node, record] of this.#nodes) {
      const path = record.workspaces.get(name)
      if (path === undefined) continue
      matches.push({ node, nodeId: record.nodeId, name, path })
    }
    if (matches.length === 0) return { kind: 'unknown' }
    if (matches.length === 1) {
      return { kind: 'unique', node: matches[0].node, path: matches[0].path }
    }
    return {
      kind: 'ambiguous',
      nodes: matches
        .map((match) => match.node)
        .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    }
  }

  /** Drop every listing that came from one node identity, wherever it is filed. */
  clearNodeId(nodeId: string): void {
    for (const [node, record] of this.#nodes) {
      if (record.nodeId === nodeId) this.#nodes.delete(node)
    }
  }

  /** The bucket for one identity, discarding a listing from another identity. */
  #record(node: string, nodeId: string): NodeWorkspaces {
    const existing = this.#nodes.get(node)
    if (existing !== undefined && existing.nodeId === nodeId) return existing
    const fresh: NodeWorkspaces = { nodeId, workspaces: new Map() }
    this.#nodes.set(node, fresh)
    return fresh
  }
}

/**
 * One node's workspace mutations, serialized.
 *
 * An open and a close for the same node decided concurrently would leave the
 * mirror describing a state the node never had, in whichever order the answers
 * landed. The chain never stays rejected.
 */
export class NodeChains {
  readonly #chains = new Map<string, Promise<unknown>>()

  serialize<Result>(node: string, work: () => Promise<Result>): Promise<Result> {
    return this.#serialize(`node:${node}`, work)
  }

  /** Opens serialize host-wide because an omitted name is chosen by the node. */
  serializeOpen<Result>(work: () => Promise<Result>): Promise<Result> {
    return this.#serialize('workspace-open', work)
  }

  #serialize<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    const next = previous.then(work, work)
    this.#chains.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }
}

/**
 * Graceful budget the host grants a close it starts on the caller's behalf.
 *
 * The grouped tool exposes no close timeout, and a conflict rollback must not
 * wait forever: both use this one finite wait.
 */
export const HOST_WORKSPACE_CLOSE_TIMEOUT_MS = 30_000

/**
 * Extra transport budget one close request gets beyond its native wait.
 *
 * `timeout_ms` is a *wait* budget: the node answers `timeout` while its cleanup
 * continues. The request deadline must outlive it, or the transport's own
 * expiry would mask the node's answer and look like a failed close.
 */
export const WORKSPACE_CLOSE_DEADLINE_HEADROOM_MS = 5_000

/** One workspace row, mapped onto the model-facing summary. */
export function summaryOf(node: string, info: WorkspaceInfo): WorkspaceSummary {
  return {
    node,
    name: info.name,
    path: info.path,
    status: String(info.status),
    // Older payloads predate the lease fields; the wire default is the honest
    // reading, not a missing identity.
    lifecycle: String(info.lifecycle ?? 'open'),
    holderCount: info.holder_count ?? 0,
    mcp: info.mcp.map((service) => service.server),
    lsp: info.lsp.map((service) => service.server),
  }
}

/** The alias table: synchronous resolution over the mirror, live answers for the rest. */
export class Bindings {
  readonly #registry: NodeRegistryPort
  readonly #catalog: WorkspaceCatalog
  readonly #rpc: RpcPort
  readonly #chains: NodeChains

  constructor(
    registry: NodeRegistryPort,
    catalog: WorkspaceCatalog,
    rpc: RpcPort,
    chains: NodeChains,
  ) {
    this.#registry = registry
    this.#catalog = catalog
    this.#rpc = rpc
    this.#chains = chains
  }

  nodesFor(workspace: string): readonly string[] {
    const nodes = new Set<string>()
    for (const entry of this.#catalog.list()) {
      if (entry.name === workspace) nodes.add(entry.node)
    }
    return [...nodes]
  }

  /** Where one workspace name lives, without another round trip. */
  locate(workspace: string): WorkspaceLocation {
    return this.#catalog.locate(workspace)
  }

  root(node: string, workspace: string): string {
    const entry = this.#catalog.list(node).find((row) => row.name === workspace)
    // An unmirrored binding answers with no root rather than failing the call:
    // the node may hold the alias and the request that follows carries it.
    return entry?.path ?? ''
  }

  async list(
    node?: string,
    permitNode?: (node: string) => boolean,
  ): Promise<readonly WorkspaceSummary[]> {
    const metas =
      node === undefined
        ? (await this.#registry.list()).filter((meta) => meta.online)
        : [await this.#registry.info(node)].filter((meta) => meta !== undefined)
    const visible = permitNode === undefined ? metas : metas.filter((meta) => permitNode(meta.name))
    const rows: WorkspaceSummary[] = []
    for (const meta of visible) {
      const collected: WorkspaceInfo[] = []
      let selector: readonly string[] | undefined
      for (;;) {
        const answer = await this.#rpc.request<{
          readonly workspaces?: readonly WorkspaceInfo[]
          readonly next_selector?: readonly string[]
        }>(meta.name, METHOD_WORKSPACE_LIST, selector === undefined ? {} : { selector }, {
          mirror: false,
        })
        const page = Array.isArray(answer?.workspaces) ? answer.workspaces : []
        collected.push(...page)
        if (answer?.next_selector === undefined) break
        selector = answer.next_selector
      }
      if (meta.nodeId !== undefined) {
        this.#catalog.replace(meta.name, meta.nodeId, collected)
      }
      for (const info of collected) rows.push(summaryOf(meta.name, info))
    }
    return rows
  }

  bind(
    node: string,
    path: string,
    name?: string,
    options: WorkspaceOpenOptions = {},
  ): Promise<WorkspaceSummary> {
    const { enforceUniqueName = false, agent } = options
    const lease = agentOption(agent)
    const open = () =>
      this.#chains.serialize(node, async () => {
        if (enforceUniqueName && name !== undefined) {
          const existing = this.#catalog.locate(name)
          if (
            existing.kind === 'ambiguous' ||
            (existing.kind === 'unique' && existing.node !== node)
          ) {
            throw new CoreError('ws_name_taken', `workspace name ${name} is already in use`, {
              name,
            })
          }
        }
        const info = await this.#rpc.request<WorkspaceInfo>(
          node,
          METHOD_WORKSPACE_OPEN,
          {
            path,
            ...(name === undefined ? {} : { name }),
          },
          lease,
        )
        if (!enforceUniqueName) return summaryOf(node, info)
        const location = this.#catalog.locate(info.name)
        const conflict =
          location.kind === 'ambiguous' || (location.kind === 'unique' && location.node !== node)
        if (!conflict) return summaryOf(node, info)

        // The node derives an omitted name from its canonical root. Only its
        // answer reveals that name, so a cross-node collision is rolled back
        // here — under the same lease identity that just acquired it.
        try {
          await this.#rpc.request(
            node,
            METHOD_WORKSPACE_CLOSE,
            { name: info.name, timeout_ms: HOST_WORKSPACE_CLOSE_TIMEOUT_MS },
            this.#closeOptions(agent, HOST_WORKSPACE_CLOSE_TIMEOUT_MS),
          )
        } catch {
          throw new CoreError(
            'upstream_error',
            `workspace ${info.name} conflict rollback failed on ${node}`,
            { reason: 'workspace_open_rollback_failed', workspace: info.name },
          )
        }
        throw new CoreError('ws_name_taken', `workspace name ${info.name} is already in use`, {
          name: info.name,
        })
      })
    return enforceUniqueName ? this.#chains.serializeOpen(open) : open()
  }

  async unbind(
    node: string,
    name: string,
    options: WorkspaceCloseOptions,
  ): Promise<WorkspaceSummary> {
    const close = () =>
      this.#chains.serialize(node, async () => {
        const info = await this.#rpc.request<WorkspaceInfo>(
          node,
          METHOD_WORKSPACE_CLOSE,
          { name, timeout_ms: options.timeoutMs },
          this.#closeOptions(options.agent, options.timeoutMs),
        )
        return summaryOf(node, info)
      })
    // Flat opens may reuse a name only after its old close has updated the
    // mirror. Grouped opens keep their legacy per-node ordering.
    return options.coordinateOpen === true ? this.#chains.serializeOpen(close) : close()
  }

  /** The transport facts every close carries, agent label included. */
  #closeOptions(
    agent: string | undefined,
    timeoutMs: number,
  ): { readonly deadlineMs: number; readonly agent?: string } {
    return {
      // The native budget only bounds the wait; the answer still has to cross
      // the socket, so the request deadline outlives it.
      deadlineMs: timeoutMs + WORKSPACE_CLOSE_DEADLINE_HEADROOM_MS,
      ...agentOption(agent),
    }
  }
}
