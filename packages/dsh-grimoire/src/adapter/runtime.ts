/**
 * The plugin's side of the arcanist runtime: the one world the tools run in.
 *
 * Arcanist owns the tools; this module owns everything they reach. Each face it
 * implements is the narrow port the core declares — a node request, a workspace
 * binding table, a registry projection, the storage domain, the per-Agent
 * snapshots, the anchor table — so a mapping from "a tool asked for X" to "a
 * socket frame, a store read, or a registry record" exists exactly once, here.
 *
 * Three rules shape the wiring.
 *
 * **The wire is routed before it is sent.** A port resolves the registry name to
 * the admitted identity and then to the live link. A name with no record is
 * `node_unknown`; a record with no online status or no attached link is
 * `node_offline`. Those are the codes the plan says sigil decides before
 * routing, and deciding them here keeps the core free of anything link-shaped.
 *
 * **The call owns its cancellation.** `RpcPort` is built per call, closing over
 * the call's signal and Agent label, because the core's sources pass no options
 * — a source says *what* to ask, and the adapter says *as whom* and *until
 * when*. Deadlines are per method, taken from the same table the retired tools
 * used, so a workspace open or an MCP call keeps the budget it always had.
 *
 * **The workspace mirror is fed by the wire, not by a caller.** Resolution needs
 * a synchronous answer (`node` is missing → which node holds this workspace?),
 * so the alias table is a mirror. It is updated by observing `workspace.*`
 * answers inside the RPC port, which means `list`, `open`, `close`, `reload` and
 * `status` all keep it aligned without any tool remembering to.
 *
 * The context push rides the workspace open: a workspace registers rules and a
 * skill index once, and `deliver` says whether this Agent still needs the block.
 * It is a projection of the open's answer, so it belongs beside the open rather
 * than in a second tool.
 */
import type {
  AnchorStore,
  BindingPort,
  CallContext,
  FsSource,
  GlobalStorePort,
  LspSource,
  McpSource,
  Json,
  Metrics,
  NodeInfo,
  NodeName,
  NodeRegistryPort,
  ObservationStore,
  ResultStorePort,
  Runtime,
  RpcPort,
  ToolContext,
  WorkspaceSource,
  WorkspaceSummary,
} from 'arcanist'
import {
  CoreError,
  MemoryAnchorStore,
  MemoryObservationStore,
  fsSource,
  globalSource,
  jobSource,
  lspSource,
  mcpSource,
  nodeSource,
  resultSource,
  shellSource,
  textOutcome,
  workspaceSource,
} from 'arcanist'
import {
  describeError,
  isSigilError,
  SigilError,
  type NodeMeta,
  type NodeRegistry,
  type SigilLink,
  type WorkspaceInfo,
} from 'sigil'
import { imagePort } from '#src/adapter/image'
import { ANONYMOUS_AGENT_ID, type RuntimeFor } from '#src/adapter/tool'
import type { WorkspaceCatalog } from '#src/resources/workspace-catalog'
import type { PushDelivery } from '#src/push/context-push'
import { reportMutation, type RemoteToolHooks } from '#src/tools/hooks'
import {
  GLOBAL_REMOVE_MAX_KEYS,
  globalRemovalTarget,
  globalStorageUnavailable,
  storageGlobalStore,
} from '#src/storage/global'
import type { ResultStore } from '#src/results/store'

/**
 * Default request budget, matching the retired tools' workspace-scale default.
 *
 * A method without an entry in {@link DEADLINE_BY_METHOD} is a small read or a
 * listing, and ten seconds is the budget those have always had.
 */
const DEFAULT_DEADLINE_MS = 10_000

/** Longest any one request may take; methods that legitimately run long override it. */
const DEADLINE_BY_METHOD: Readonly<Record<string, number>> = {
  'fs.stat': 30_000,
  'fs.list': 30_000,
  'fs.read': 30_000,
  'fs.write': 30_000,
  'fs.edit': 30_000,
  'fs.delete': 30_000,
  'search.glob': 30_000,
  'search.grep': 30_000,
  // A node kills the command at its own budget and answers with what it
  // produced; this only bounds an answer that never arrives.
  'shell.run': 605_000,
  'shell.start': 30_000,
  'job.output': 15_000,
  'job.list': 10_000,
  'job.kill': 15_000,
  'workspace.list': 10_000,
  'workspace.status': 10_000,
  'workspace.reload': 60_000,
  'workspace.open': 60_000,
  'workspace.close': 10_000,
  'mcp.list': 30_000,
  'mcp.describe': 30_000,
  'mcp.call': 120_000,
  'mcp.start': 60_000,
  'mcp.stop': 60_000,
  'mcp.restart': 60_000,
  'lsp.diagnostics': 60_000,
  'lsp.definition': 30_000,
  'lsp.references': 30_000,
  'lsp.hover': 30_000,
}

/** Everything the runtime is built from: the plugin's own live state. */
export interface RuntimeDeps {
  /** Admitted nodes, by identity and by registry name. */
  readonly registry: NodeRegistry
  /** The live link for one admitted identity, when one is attached. */
  readonly linkFor: (nodeId: string) => SigilLink | undefined
  /** The synchronous mirror of every node's workspace aliases. */
  readonly catalog: WorkspaceCatalog
  /** Per-Agent result snapshots. */
  readonly results: ResultStore
  /**
   * The plugin context, read structurally for the storage domain.
   *
   * It is `unknown` on purpose: the global layer resolves its domain through
   * `ctx.get('storageDomain')` at call time, so an unmounted facility is a
   * `storage_unavailable` answer rather than a wiring decision made at load.
   */
  readonly ctx: unknown
  /** The `workspace open` context push; omitted means no push is attempted. */
  readonly push?: PushDelivery
  /**
   * Deployment choice: ask the node to format whatever `write`/`edit` lands.
   *
   * It is a deployment decision, never a model argument, so the adapter adds it
   * to the two mutation requests instead of exposing a switch in a schema. The
   * node owns the contract: an unsupported or failing formatter never fails the
   * mutation and never loses the bytes.
   */
  readonly formatOnWrite?: boolean
  /**
   * The fact sink the retired tools used to report through.
   *
   * `res open`, `write` and `edit` owed one sentence each — a workspace was
   * registered, a mutation landed — to whoever reacts to it, which in this
   * deployment is the language-server configuration hints. The adapter reports
   * the same facts from the same successful answers, so the hints keep working
   * across the tool-surface change.
   */
  readonly hooks?: RemoteToolHooks
  /**
   * The read-version memory, when a caller wants to own it.
   *
   * One map serves the whole plugin — a read through `read` must authorize a
   * `write` made in the same conversation — and it holds no clock at all: the
   * node decides whether a version is still current.
   */
  readonly observations?: ObservationStore
  /** Adapter log door for failures the core never sees. */
  readonly log: (message: string) => void
}

/** The admitted identity and live link behind one name, when both exist. */
interface Routed {
  readonly meta: NodeMeta
  readonly link: SigilLink
}

/** Route one name without failing: absent means there is nothing to report to. */
function linkOf(deps: RuntimeDeps, node: NodeName): Routed | undefined {
  const meta = deps.registry.findByName(node)
  if (meta === undefined) return undefined
  const link = deps.linkFor(meta.node_id)
  return link === undefined ? undefined : { meta, link }
}

/** What the plugin needs from the runtime: the anchor table and the per-call factory. */
export interface ArcanistRuntime {
  /** The one anchor table; the plugin owns Agent inheritance and lifetime. */
  readonly anchors: AnchorStore
  /**
   * The versions this process has read, one map for the whole plugin.
   *
   * The node owns whether a version still authorizes a mutation; this only has
   * to be shared (so a read through one tool authorizes a write through another)
   * and dropped when the plugin unloads.
   */
  readonly observations: ObservationStore
  /** Build one call's complete tool context. */
  readonly runtimeFor: RuntimeFor
}

/** One workspace row, mapped onto the model-facing summary. */
function summaryOf(node: NodeName, info: WorkspaceInfo): WorkspaceSummary {
  return {
    node,
    name: info.name,
    path: info.path,
    status: String(info.status),
    mcp: info.mcp.map((service) => service.server),
    lsp: info.lsp.map((service) => service.server),
  }
}

/** Whether a value has the two fields a workspace alias is addressed by. */
function isWorkspaceInfo(value: unknown): value is WorkspaceInfo {
  if (typeof value !== 'object' || value === null) return false
  const row = value as { readonly name?: unknown; readonly path?: unknown }
  return typeof row.name === 'string' && typeof row.path === 'string'
}

/** A record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Resolve one registry name to the identity and link a request goes to. */
function route(deps: RuntimeDeps, node: NodeName): { meta: NodeMeta; link: SigilLink } {
  const meta = deps.registry.findByName(node)
  if (meta === undefined) {
    throw new CoreError('node_unknown', `no node is registered as ${node}`)
  }
  if (meta.status !== 'online') {
    throw new CoreError('node_offline', `node ${node} is offline`)
  }
  const link = deps.linkFor(meta.node_id)
  if (link === undefined) {
    throw new CoreError('node_offline', `node ${node} has no live link`)
  }
  return { meta, link }
}

/** The per-call request face: routing, deadlines, cancellation, and the mirror. */
class CallRpc implements RpcPort {
  readonly #deps: RuntimeDeps
  readonly #call: CallContext

  constructor(deps: RuntimeDeps, call: CallContext) {
    this.#deps = deps
    this.#call = call
  }

  async request<Result = unknown>(
    node: NodeName,
    method: string,
    params: unknown,
    options: { readonly signal?: AbortSignal; readonly deadlineMs?: number } = {},
  ): Promise<Result> {
    const { meta, link } = route(this.#deps, node)
    let result: Result
    const body = this.#wireParams(method, params)
    try {
      result = await link.request<Result>(method, body, {
        deadlineMs: options.deadlineMs ?? DEADLINE_BY_METHOD[method] ?? DEFAULT_DEADLINE_MS,
        signal: options.signal ?? this.#call.signal,
        agent: this.#call.agentId,
      })
    } catch (error) {
      if (!isSigilError(error)) throw error
      // The node's own code is the repair the model needs; the label says which
      // machine answered, which a multi-node conversation cannot infer.
      throw new SigilError(error.code, `${node}: ${error.message}`, {
        cause: error,
        data: error.data,
      })
    }
    this.#mirror(node, meta, method, params, result)
    return result
  }

  /**
   * The params as the wire should carry them.
   *
   * The only adapter-side addition is format-on-write: a deployment that turned
   * it on makes every `fs.write` and `fs.edit` ask the node to format the result
   * inside the same mutation. It is written here rather than in a tool schema
   * because the model never chooses it.
   */
  #wireParams(method: string, params: unknown): unknown {
    if (this.#deps.formatOnWrite !== true) return params
    if (method !== 'fs.write' && method !== 'fs.edit') return params
    const body = recordOf(params)
    return body === undefined ? params : { ...body, format: true }
  }

  /** Keep the alias mirror aligned with whatever a `workspace.*` answer said. */
  #mirror(node: NodeName, meta: NodeMeta, method: string, params: unknown, result: unknown): void {
    const catalog = this.#deps.catalog
    if (method === 'workspace.list') {
      const rows = recordOf(result)?.workspaces
      catalog.replace(node, meta.node_id, Array.isArray(rows) ? rows.filter(isWorkspaceInfo) : [])
      return
    }
    if (method === 'workspace.close') {
      const name = recordOf(params)?.name
      if (typeof name === 'string') catalog.remove(node, name)
      return
    }
    if (
      method === 'workspace.open' ||
      method === 'workspace.reload' ||
      method === 'workspace.status'
    ) {
      if (isWorkspaceInfo(result)) catalog.upsert(node, meta.node_id, result)
    }
  }
}

/**
 * One node's workspace mutations, serialized.
 *
 * A workspace is one mutable record on one node: an open and a close for the
 * same node decided concurrently would leave the mirror describing a state the
 * node never had, in whichever order the answers happened to land. The chain is
 * per node and per runtime instance (the lifetime of the plugin), and it never
 * stays rejected.
 */
class NodeChains {
  readonly #chains = new Map<NodeName, Promise<unknown>>()

  serialize<Result>(node: NodeName, work: () => Promise<Result>): Promise<Result> {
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

/** The alias table: synchronous resolution over the mirror, live answers for the rest. */
class Bindings implements BindingPort {
  readonly #deps: RuntimeDeps
  readonly #rpc: RpcPort
  readonly #chains: NodeChains

  constructor(deps: RuntimeDeps, rpc: RpcPort, chains: NodeChains) {
    this.#deps = deps
    this.#rpc = rpc
    this.#chains = chains
  }

  nodesFor(workspace: string): readonly NodeName[] {
    const nodes = new Set<NodeName>()
    for (const entry of this.#deps.catalog.list()) {
      if (entry.name === workspace) nodes.add(entry.node)
    }
    return [...nodes]
  }

  root(node: NodeName, workspace: string): string {
    const entry = this.#deps.catalog.list(node).find((row) => row.name === workspace)
    // The node is the authority on what a workspace is and where it starts: a
    // name the mirror has not seen yet is still a name the node may hold, and
    // the request that follows carries it. So an unmirrored binding answers
    // with no root rather than failing the call — the only consumer of this
    // value would be a caller that prepends it, and there is none.
    return entry?.path ?? ''
  }

  async list(node?: NodeName): Promise<readonly WorkspaceSummary[]> {
    // Every online node answers for itself; an offline one cannot, and its
    // entries stay in the mirror so a later `list` reports them again.
    const names =
      node === undefined
        ? this.#deps.registry
            .list()
            .filter((meta) => meta.status === 'online')
            .map((meta) => meta.name)
        : [node]
    const rows: WorkspaceSummary[] = []
    for (const name of names) {
      const answer = await this.#rpc.request<{ readonly workspaces?: readonly WorkspaceInfo[] }>(
        name,
        'workspace.list',
        {},
      )
      const workspaces = Array.isArray(answer?.workspaces) ? answer.workspaces : []
      for (const info of workspaces) rows.push(summaryOf(name, info))
    }
    return rows
  }

  bind(node: NodeName, path: string, name?: string): Promise<WorkspaceSummary> {
    return this.#chains.serialize(node, async () => {
      const info = await this.#rpc.request<WorkspaceInfo>(node, 'workspace.open', {
        path,
        ...(name === undefined ? {} : { name }),
      })
      return summaryOf(node, info)
    })
  }

  async unbind(node: NodeName, name: string): Promise<void> {
    await this.#chains.serialize(node, () =>
      this.#rpc.request<unknown>(node, 'workspace.close', { name }),
    )
  }
}

/** The registry as the model reads it: metadata plus the agent-state root. */
function nodePort(deps: RuntimeDeps): NodeRegistryPort {
  const project = (meta: NodeMeta): NodeInfo => ({
    name: meta.name,
    online: meta.status === 'online',
    // The operator's grouping, not a guess from `os`/`arch`: several nodes of
    // one physical machine may share it, which is the only reason it exists.
    machine: meta.machine.length === 0 ? undefined : meta.machine,
    nodeId: meta.node_id,
    // The full notes, not the listing summary: `node` with a name is a read of
    // one node, and the wire already bounds the text. The registry keeps it
    // from the handshake, so an offline node still answers.
    description: deps.registry.description(meta.name),
    agentsRoot: deps.registry.agentsRoot(meta.node_id),
    capabilities: [...meta.capabilities],
  })
  return {
    async list() {
      return deps.registry.list().map(project)
    },
    async info(name) {
      const meta = deps.registry.findByName(name)
      return meta === undefined ? undefined : project(meta)
    },
  }
}

/** The global layer, resolved per call so a late-mounted domain is still reachable. */
function globalPort(deps: RuntimeDeps): GlobalStorePort {
  const store = () => {
    const opened = storageGlobalStore(deps.ctx)
    if (opened === undefined) throw globalStorageUnavailable('the global layer')
    return opened
  }
  return {
    async list() {
      const rows = await store().list('')
      return rows.map((row) => ({
        file: row.path,
        bytes: row.bytes,
        // The store's version token is the write stamp; the port states it as a
        // number so a reader never has to know the token's spelling.
        updatedAt: Number(row.version),
      }))
    },
    async read(file) {
      const found = await store().read(file)
      if (found === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not stored`, {
          data: { reason: 'not_found' },
        })
      }
      return { body: found.body, updatedAt: Number(found.version) }
    },
    async write(file, body) {
      const written = await store().write(file, body)
      return { updatedAt: Number(written.version) }
    },
    async delete(file) {
      const global = store()
      const target = globalRemovalTarget(file)
      if (target === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not a removable path`, {
          data: { reason: 'not_found' },
        })
      }
      if (target.kind === 'file') {
        await global.remove(target.key)
        return
      }
      // A skill is its whole directory, the unit a deletion names. The bound is
      // the store's own removal budget; refusing beats deleting half of it.
      const keys = await global.list(target.prefix)
      if (keys.length > GLOBAL_REMOVE_MAX_KEYS) {
        throw new SigilError(
          'path_invalid',
          `skill ${target.name} has ${keys.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
          { data: { reason: 'too_many_entries' } },
        )
      }
      for (const key of keys) await global.remove(key.path)
    },
  }
}

/** The per-Agent snapshots, windowed the same way every other text read is. */
function resultPort(deps: RuntimeDeps): ResultStorePort {
  return {
    async list(agentId) {
      return deps.results.list(agentId).map((stored) => ({
        id: stored.id,
        kind: 'text',
        bytes: stored.bytes,
      }))
    },
    async read(agentId, id, offset, limit) {
      const stored = deps.results.read(agentId, id)
      if (stored === undefined) {
        throw new SigilError('path_invalid', `result ${id} is not readable by this agent`, {
          data: { reason: 'not_found' },
        })
      }
      const lines = stored.text.split('\n')
      const start = Math.max(0, offset - 1)
      return {
        id,
        offset: start + 1,
        totalLines: lines.length,
        lines: lines
          .slice(start, start + limit)
          .map((text, index) => ({ number: start + index + 1, text })),
      }
    },
  }
}

/**
 * Tool timing, which this slice does not measure.
 *
 * dsh already times and presents tool calls, so the adapter would only be
 * duplicating its own observability; the port is implemented rather than
 * omitted because the core's `Runtime` declares it, and a later slice that
 * wants per-node latency attribution has the one seam it needs.
 */
const METRICS: Metrics = {
  observe() {},
}

/**
 * The filesystem source plus the mutation facts a successful write or edit owes.
 *
 * The image branch is wired here, not in the core: `mode: "img"` leaves the RPC
 * port behind and goes through the port that streams bytes from a node and saves
 * them into this deployment's attachment store, so the core still owns only the
 * outcome shape and this module owns everything that needs a link or a store.
 *
 * The language-server hints learn about a mutation the same way they always did:
 * `write`/`edit` report one fact after the node confirms it, and the listener
 * decides whether a configuration hint is worth appending. Nothing here waits
 * for it, and nothing here looks at what it does — {@link reportMutation} drops
 * a call with no workspace, no agent, or no reader, so a hint can never turn a
 * successful mutation into a failed one.
 */
function fsPort(
  deps: RuntimeDeps,
  rpc: RpcPort,
  call: CallContext,
  observations: ObservationStore,
): FsSource {
  const inner = fsSource(rpc, imagePort(deps, call), observations)
  const hooks = deps.hooks
  if (hooks === undefined) return inner
  const report = (node: NodeName, workspace: string | undefined, value: Json): void => {
    const resultPath = recordOf(value)?.path
    const routed = linkOf(deps, node)
    if (typeof resultPath !== 'string' || routed === undefined) return
    reportMutation({
      hooks,
      agentId: call.agentId === ANONYMOUS_AGENT_ID ? undefined : call.agentId,
      node,
      nodeId: routed.meta.node_id,
      link: routed.link,
      workspace,
      resultPath,
    })
  }
  return {
    ...inner,
    async write(scope, path, content) {
      const outcome = await inner.write(scope, path, content)
      report(scope.node, scope.workspace, outcome.value)
      return outcome
    },
    async edit(scope, path, op) {
      const outcome = await inner.edit(scope, path, op)
      report(scope.node, scope.workspace, outcome.value)
      return outcome
    },
  }
}

/**
 * The workspace source plus the two facts and one projection a lifecycle owes.
 *
 * An open reports the registered workspace to the hints and appends this
 * Agent's context push, in that order, from one answer: the workspace name is
 * whatever the node derived, and both consumers need the same name and root. A
 * close ends the open generation. Neither report can fail the call.
 */
function workspacePort(
  deps: RuntimeDeps,
  rpc: RpcPort,
  bindings: BindingPort,
  call: CallContext,
): WorkspaceSource {
  const inner = workspaceSource(rpc, bindings)
  const { hooks, push } = deps
  if (hooks === undefined && push === undefined) return inner
  return {
    ...inner,
    async open(node, path, name) {
      const outcome = await inner.open(node, path, name)
      const opened = recordOf(outcome.value)
      const workspace = typeof opened?.name === 'string' ? opened.name : undefined
      if (workspace === undefined) return outcome
      const routed = linkOf(deps, node)
      const agentId = call.agentId === ANONYMOUS_AGENT_ID ? undefined : call.agentId
      if (agentId !== undefined && hooks !== undefined && routed !== undefined) {
        hooks.workspaceOpened({
          agentId,
          node,
          nodeId: routed.meta.node_id,
          link: routed.link,
          workspace,
          root: typeof opened?.path === 'string' ? opened.path : '',
        })
      }
      if (push === undefined || agentId === undefined) return outcome
      const block = await deliverPush(deps, push, call, node, workspace, routed)
      if (block === undefined) return outcome
      return { ...outcome, content: [...outcome.content, { type: 'text', text: block }] }
    },
    async close(node, name) {
      const outcome = await inner.close(node, name)
      const routed = linkOf(deps, node)
      if (hooks !== undefined && routed !== undefined) {
        hooks.workspaceClosed(routed.meta.node_id, name)
      }
      return outcome
    },
  }
}

/**
 * Render this Agent's push block for one successful open, if it needs one.
 *
 * A push never fails the open: a node that cannot be read, a store that is not
 * mounted, or a budget that runs out becomes one note inside the block. The
 * workspace name is the one the node answered with, and a link that left in the
 * meantime contributes no push rather than an error.
 */
async function deliverPush(
  deps: RuntimeDeps,
  push: PushDelivery,
  call: CallContext,
  node: NodeName,
  workspace: string,
  routed: Routed | undefined,
): Promise<string | undefined> {
  if (routed === undefined) return undefined
  const agentsRoot = deps.registry.agentsRoot(routed.meta.node_id)
  try {
    return await push.deliver({
      agentId: call.agentId,
      node,
      nodeId: routed.meta.node_id,
      link: routed.link,
      workspace,
      signal: call.signal,
      store: storageGlobalStore(deps.ctx),
      ...(agentsRoot === undefined ? {} : { agentsRoot }),
    })
  } catch (error) {
    return `[context push] unavailable — ${describeError(error)}`
  }
}

/**
 * Most workspaces one cross-deployment listing reads.
 *
 * A listing is a discovery step, not a survey: the model needs enough rows to
 * pick a workspace, and a deployment with more than this many open workspaces is
 * told so instead of being paged through by one call.
 */
export const FANOUT_MAX_WORKSPACES = 32

/** Per-workspace calls one fan-out keeps in flight, so a large listing stays polite. */
const FANOUT_CONCURRENCY = 4

/** One workspace a fan-out addresses. */
interface FanoutTarget {
  readonly node: NodeName
  readonly workspace: string
}

/** The one row one workspace answered with, or why it could not answer. */
type FanoutAnswer<Row> =
  | { readonly target: FanoutTarget; readonly rows: readonly Row[] }
  | { readonly target: FanoutTarget; readonly error: string }

/** Run `work` over every item with bounded concurrency, preserving order. */
async function inChunks<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = []
  for (let at = 0; at < items.length; at += FANOUT_CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(at, at + FANOUT_CONCURRENCY).map(work))))
  }
  return results
}

/**
 * The workspaces one scope-less listing covers, and how many there are.
 *
 * The mirror already holds what each online node reported, so the enumeration is
 * a `workspace.list` per node rather than a new concept; the cap is applied to
 * the ordered result, and `total` is what lets the answer say it was cut.
 */
async function fanoutTargets(
  bindings: BindingPort,
): Promise<{ readonly targets: readonly FanoutTarget[]; readonly total: number }> {
  const rows = await bindings.list()
  return {
    targets: rows
      .slice(0, FANOUT_MAX_WORKSPACES)
      .map((row) => ({ node: row.node, workspace: row.name })),
    total: rows.length,
  }
}

/** The server rows one `mcp.list` value carries, narrowed to names. */
function mcpRows(value: Json): Array<{ readonly server: string; readonly toolNames: string[] }> {
  const servers = recordOf(value)?.['servers']
  if (!Array.isArray(servers)) return []
  return servers.flatMap((entry) => {
    const row = recordOf(entry)
    const server = row?.['server']
    if (typeof server !== 'string') return []
    const tools = Array.isArray(row?.['tools']) ? row['tools'] : []
    return [
      {
        server,
        toolNames: tools.flatMap((tool) => {
          const name = recordOf(tool)?.['name']
          return typeof name === 'string' ? [name] : []
        }),
      },
    ]
  })
}

/**
 * MCP discovery, fanned out over every workspace when the call named none.
 *
 * `mcp` with no node and no workspace is a question about the deployment — "what
 * does this machine offer?" — and a `target_required` answer would make the model
 * guess workspaces one at a time. The fan-out therefore lists servers per open
 * workspace and folds them into one table whose rows carry the node and workspace
 * the model must pass to `call`/`resource`/`start`. A workspace that cannot answer
 * is one error row: the listing itself is still a success.
 */
function mcpPort(rpc: RpcPort, bindings: BindingPort): McpSource {
  const inner = mcpSource(rpc)
  return {
    ...inner,
    async list(scope, server) {
      if (scope !== undefined) return inner.list(scope, server)
      const { targets, total } = await fanoutTargets(bindings)
      const answers = await inChunks<
        FanoutTarget,
        FanoutAnswer<{ server: string; toolNames: string[] }>
      >(targets, async (target) => {
        try {
          const outcome = await inner.list(
            { node: target.node, workspace: target.workspace },
            server,
          )
          return { target, rows: mcpRows(outcome.value) }
        } catch (error) {
          return { target, error: describeError(error) }
        }
      })
      const servers: Json[] = []
      const errors: Json[] = []
      const lines: string[] = []
      for (const answer of answers) {
        const at = `node=${answer.target.node} workspace=${answer.target.workspace}`
        if ('error' in answer) {
          errors.push({ ...answer.target, error: answer.error })
          lines.push(`${at}: mcp.list failed — ${answer.error}`)
          continue
        }
        for (const row of answer.rows) {
          servers.push({ ...answer.target, server: row.server, tools: row.toolNames })
          lines.push(`${at} server=${row.server}: ${row.toolNames.join(', ') || '(no tools)'}`)
        }
      }
      if (total > FANOUT_MAX_WORKSPACES) {
        lines.push(`(truncated; ${FANOUT_MAX_WORKSPACES} of ${total} workspaces listed)`)
      }
      return textOutcome(
        {
          total,
          truncated: total > FANOUT_MAX_WORKSPACES,
          workspaces: targets.map((target) => ({ ...target })),
          servers,
          errors,
        },
        lines.join('\n') || '(no MCP servers)',
      )
    },
  }
}

/**
 * LSP discovery, fanned out the same way.
 *
 * The rows are exactly a `workspace.status` answer per workspace, flattened with
 * the two fields a navigation call needs: an unknown-scope `lsp` asks which
 * servers exist where, and the model copies `node`/`workspace` from the row it
 * picked.
 */
function lspPort(rpc: RpcPort, bindings: BindingPort): LspSource {
  const inner = lspSource(rpc)
  return {
    ...inner,
    async list(scope) {
      if (scope !== undefined) return inner.list(scope)
      const { targets, total } = await fanoutTargets(bindings)
      const answers = await inChunks<
        FanoutTarget,
        FanoutAnswer<{ server: string; status?: string }>
      >(targets, async (target) => {
        try {
          const info = await rpc.request<WorkspaceInfo>(target.node, 'workspace.status', {
            name: target.workspace,
          })
          return {
            target,
            rows: (Array.isArray(info?.lsp) ? info.lsp : []).map((service) => ({
              server: service.server,
              ...(service.status === undefined ? {} : { status: String(service.status) }),
            })),
          }
        } catch (error) {
          return { target, error: describeError(error) }
        }
      })
      const servers: Json[] = []
      const errors: Json[] = []
      const lines: string[] = []
      for (const answer of answers) {
        const at = `node=${answer.target.node} workspace=${answer.target.workspace}`
        if ('error' in answer) {
          errors.push({ ...answer.target, error: answer.error })
          lines.push(`${at}: workspace.status failed — ${answer.error}`)
          continue
        }
        for (const row of answer.rows) {
          servers.push({ ...answer.target, ...row })
          lines.push(`${at} server=${row.server} (${row.status ?? 'unknown'})`)
        }
      }
      if (total > FANOUT_MAX_WORKSPACES) {
        lines.push(`(truncated; ${FANOUT_MAX_WORKSPACES} of ${total} workspaces listed)`)
      }
      return textOutcome(
        {
          total,
          truncated: total > FANOUT_MAX_WORKSPACES,
          workspaces: targets.map((target) => ({ ...target })),
          servers,
          errors,
        },
        lines.join('\n') || '(no language servers)',
      )
    },
  }
}

/**
 * Build the runtime this plugin serves every tool from.
 *
 * One instance per plugin process: the anchor table, the node chains, and the
 * mirror are process-wide facts, exactly like the links they describe. Only the
 * RPC face and the alias table are per call, because only they carry a signal
 * and an Agent label.
 *
 * @param deps - the registry, the live links, the mirror, the stores, and the
 *   optional push.
 * @returns the anchor table plus the per-call context factory.
 */
export function createArcanistRuntime(deps: RuntimeDeps): ArcanistRuntime {
  const anchors = new MemoryAnchorStore()
  const chains = new NodeChains()
  const nodes = nodePort(deps)
  const globals = globalPort(deps)
  const results = resultPort(deps)
  const observations = deps.observations ?? new MemoryObservationStore()

  const runtimeFor: RuntimeFor = (_exec, call) => {
    const rpc = new CallRpc(deps, call)
    const bindings = new Bindings(deps, rpc, chains)
    const runtime: Runtime = {
      anchors,
      bindings,
      node: nodeSource(nodes),
      workspace: workspacePort(deps, rpc, bindings, call),
      fs: fsPort(deps, rpc, call, observations),
      mcp: mcpPort(rpc, bindings),
      lsp: lspPort(rpc, bindings),
      global: globalSource(globals),
      results: resultSource(results),
      shell: shellSource(rpc),
      job: jobSource(rpc),
      metrics: METRICS,
    }
    const ctx: ToolContext = { ...call, ...runtime, anchor: anchors.get(call.agentId) }
    return ctx
  }

  return { anchors, observations, runtimeFor }
}
