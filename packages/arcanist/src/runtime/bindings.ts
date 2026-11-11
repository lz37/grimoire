/**
 * The workspace alias mirror and the request-shaped binding operations.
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
import { METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN } from 'sigil'
import type { WorkspaceInfo } from 'sigil'
import type { NodeRegistryPort, RpcPort, WorkspaceSummary } from '#arcanist/ports/types'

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

/** Mirror of every node's reported workspaces. */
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

  /** Drop everything a node reported, without recording a new listing. */
  clearNode(node: string): void {
    this.#nodes.delete(node)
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
    const previous = this.#chains.get(node) ?? Promise.resolve()
    const next = previous.then(work, work)
    this.#chains.set(
      node,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }
}

/** One workspace row, mapped onto the model-facing summary. */
function summaryOf(node: string, info: WorkspaceInfo): WorkspaceSummary {
  return {
    node,
    name: info.name,
    path: info.path,
    status: String(info.status),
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

  root(node: string, workspace: string): string {
    const entry = this.#catalog.list(node).find((row) => row.name === workspace)
    // An unmirrored binding answers with no root rather than failing the call:
    // the node may hold the alias and the request that follows carries it.
    return entry?.path ?? ''
  }

  async list(node?: string): Promise<readonly WorkspaceSummary[]> {
    const metas =
      node === undefined
        ? (await this.#registry.list()).filter((meta) => meta.online)
        : [await this.#registry.info(node)].filter((meta) => meta !== undefined)
    const rows: WorkspaceSummary[] = []
    for (const meta of metas) {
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

  bind(node: string, path: string, name?: string): Promise<WorkspaceSummary> {
    return this.#chains.serialize(node, async () => {
      const info = await this.#rpc.request<WorkspaceInfo>(node, METHOD_WORKSPACE_OPEN, {
        path,
        ...(name === undefined ? {} : { name }),
      })
      return summaryOf(node, info)
    })
  }

  async unbind(node: string, name: string): Promise<void> {
    await this.#chains.serialize(node, () =>
      this.#rpc.request<unknown>(node, METHOD_WORKSPACE_CLOSE, { name }),
    )
  }
}
