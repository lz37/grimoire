/**
 * In-memory mirror of the workspace names and root directories each node has
 * reported, keyed by registry node name.
 *
 * `res search` has to turn a workspace wildcard into concrete roots without
 * asking every node first: the scope is planned entirely from what sigil
 * already knows, and only the resulting roots produce `search.*` requests. That
 * is what makes expansion deterministic and lets the machine/root budget be
 * decided before any node is contacted. The mirror therefore holds exactly the
 * facts a root needs — the registry node name, the `node_id` whose answer
 * produced the listing, and each workspace's name and canonical path — and
 * nothing about services, status, or liveness: those change under the model's
 * feet and are the node's to answer.
 *
 * Writes state the identity they observed. A listing is only meaningful for the
 * `node_id` that reported it, so a write under a different identity drops the
 * old listing first: a reinstalled or re-keyed machine reuses neither its old
 * workspaces nor its old root paths. {@link WorkspaceCatalog.clearNode} and
 * {@link WorkspaceCatalog.clearNodeId} expose the same rule to a caller that
 * sees the identity change before a new listing arrives; the latter matches the
 * identity itself, so it also reaches a listing filed under an alias the
 * machine no longer holds. An entry is never invalidated by a node going
 * offline — the root still belongs in a plan, where the fan-out reports it
 * under `skipped` instead of silently pretending the workspace vanished.
 *
 * Entries are sorted by node name and then by workspace name, which is the
 * order a model reads them in and the order planned roots are reported in.
 */
import type { WorkspaceInfo } from '#src/protocol.gen'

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

/**
 * The half of a workspace descriptor a root needs.
 *
 * It is intentionally narrower than the wire's `WorkspaceInfo`: a catalog write
 * accepts that descriptor structurally, while the type states that service
 * status is not retained here.
 */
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

  /**
   * Every remembered workspace, ordered by node name and then workspace name.
   * @param node - optional exact node name; omitted reads every node.
   * @returns a snapshot; later writes never mutate a returned entry.
   */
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

  /**
   * Record one workspace the node reports.
   * @param node - registry name of the node.
   * @param nodeId - identity the report came from; a different one replaces the
   *   whole listing before this entry is written.
   * @param info - workspace name and canonical root.
   */
  upsert(node: string, nodeId: string, info: WorkspaceCatalogInfo): void {
    const record = this.#record(node, nodeId)
    record.workspaces.set(info.name, info.path)
  }

  /**
   * Replace one node's whole listing with the answer a node just gave.
   *
   * This is the shape a `workspace.list` answer arrives in, so stale names
   * disappear the moment the node stops reporting them. A repeated name keeps
   * the last path, which is the only one that can be true of a live node.
   *
   * @param node - registry name of the node.
   * @param nodeId - identity that answered.
   * @param infos - every workspace the node currently holds.
   */
  replace(node: string, nodeId: string, infos: readonly WorkspaceCatalogInfo[]): void {
    const workspaces = new Map<string, string>()
    for (const info of infos) workspaces.set(info.name, info.path)
    this.#nodes.set(node, { nodeId, workspaces })
  }

  /**
   * Forget one workspace, e.g. after a successful `workspace.close`.
   * @param node - registry name of the node.
   * @param name - workspace name the node no longer holds.
   */
  remove(node: string, name: string): void {
    const record = this.#nodes.get(node)
    if (record === undefined) return
    record.workspaces.delete(name)
    if (record.workspaces.size === 0) this.#nodes.delete(node)
  }

  /**
   * Drop everything a node reported, without recording a new listing.
   *
   * This is the identity-replacement path: the name now belongs to a different
   * `node_id`, and until that node answers a listing there is nothing truthful
   * to expand from.
   * @param node - registry name of the node.
   */
  clearNode(node: string): void {
    this.#nodes.delete(node)
  }

  /**
   * Drop every listing that came from one node identity, wherever it is filed.
   *
   * A name is not a durable identity: a re-keyed machine may still be mirrored
   * under an alias it no longer holds, so identity replacement cannot be a
   * single alias lookup. Matching is by `node_id`; a name that now points at a
   * different identity keeps whatever that identity has listed.
   * @param nodeId - identity whose listings are no longer trustworthy.
   */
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
