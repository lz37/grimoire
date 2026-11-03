/**
 * The one model-visible `res` tool.
 *
 * Every action reads a canonical resource, and the path says which one. Node
 * resources answer from this process's registry: `res://node`,
 * `res://node/<name-glob>` and `res://node/<name>/meta` for the listing, and
 * `res://node/<name>/status` for liveness, which is the one node resource that
 * proves anything — it drives a real `node.ping` before reporting a node as
 * reachable, because a registry entry can outlive its socket.
 *
 * Workspace resources answer from the node, never from here: `res://ws/<node>`
 * is that node's workspace collection for `list`, `res://ws/<node>/<name>` is
 * one workspace for `close` and `reload`, `.../meta` is its descriptor for
 * `list`, and `.../status` is its lifecycle for `status`. Nothing is cached on
 * this side, so a node that restarted answers with the workspaces it has now —
 * an empty collection, not a remembered one — and a workspace another session
 * closed is reported gone by the node itself.
 *
 * `mcp.start`, `mcp.stop`, `mcp.restart` and `mcp.list` take exactly one
 * workspace address plus an optional server list; omitting it selects every
 * configured server and an empty list selects none. `mcp.list` reads the tools
 * the selected *running* servers enumerated, projected to address, name and
 * short description. One tool's full native description is `list` on
 * `res://mcp/<node>/<workspace>/<server>/<tool>`, and `call` on that same
 * address executes it and returns the server's own result object. None of
 * `mcp.list`, tool detail or `call` starts a server: an unstarted server is
 * `mcp_unavailable`, and a tool the current instance did not enumerate is not
 * guessed at.
 *
 * `open` is the only action that takes a filesystem path: the workspace root as
 * `res://fs/<node>/abs/...`, plus an optional name. It registers the root and
 * reads its `.lsp.json`/`.mcp.json` names; it starts no process, which is why
 * every service it reports is `stopped` and why the result states that
 * explicitly instead of leaving the model to infer it from the status field.
 *
 * Nothing here executes remotely beyond these requests and nothing falls back to
 * local execution: a node that is unknown, offline, or silent is a failure, never
 * a quiet local answer, and no result is ever appended to a conversation as a
 * notification — the caller reads what the call returned.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  METHOD_MCP_CALL,
  METHOD_MCP_DESCRIBE,
  METHOD_MCP_LIST,
  METHOD_MCP_RESTART,
  METHOD_MCP_START,
  METHOD_MCP_STOP,
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_RELOAD,
  METHOD_WORKSPACE_STATUS,
  type NodeMeta,
  type McpCallParams,
  type McpServersParams,
  type McpToolParams,
  type WorkspaceInfo,
  type WorkspaceRef,
  isSigilError,
  SigilError,
  type SigilLink,
  RES_MCP_ROOT,
  RES_WS_ROOT,
  formatMcpToolPath,
  formatWorkspacePath,
  isMcpServerName,
  isWorkspaceName,
  parseMcpToolPath,
  parseNodeListPath,
  parseNodeStatusPath,
  parseWorkspaceListPath,
  parseWorkspacePath,
  parseWorkspaceStatusPath,
  type NodeRegistry,
} from 'sigil'
import { fail } from '#src/errors'
import { parseFsPath } from '#src/tools/fs/path'
import type { RemoteToolHooks } from '#src/tools/hooks'
import { executeSearchFanout, type SearchFanoutConfig } from '#src/tools/search/fanout'
import type { WorkspaceCatalog } from '#src/resources/workspace-catalog'

/** Model-visible tool name. */
export const RES_TOOL_NAME = 'res'
/** Relative deadline for the `node.ping` that backs `status`. */
export const NODE_PING_DEADLINE_MS = 5000
/** Relative deadline for workspace list/status/close/reload. */
export const WORKSPACE_DEADLINE_MS = 10_000
/** Relative deadline for workspace open, including canonicalization and config I/O. */
export const WORKSPACE_OPEN_DEADLINE_MS = 60_000
/** Relative deadline for MCP start, stop and restart, which may spawn a process. */
export const MCP_LIFECYCLE_DEADLINE_MS = 60_000
/** Relative deadline for MCP catalog enumeration and exact tool detail. */
export const MCP_LIST_DEADLINE_MS = 30_000
/** Relative deadline for one MCP tool call; the server may be slow. */
export const MCP_CALL_DEADLINE_MS = 120_000

/**
 * What `open` states about starting, in one line the model can act on.
 *
 * Opening is registration plus configuration reads: the node holds the root,
 * lists the servers its config names, and starts none of them. The hint is part
 * of the result because a `stopped` status alone reads like a failure, and
 * because starting a language server is a decision this connection does not make.
 */
export const WORKSPACE_START_HINT =
  'opening registers the root and reads .lsp.json/.mcp.json only: no LSP or MCP process is started here, so every service reports "stopped". Start servers on the node itself; "reload" re-reads the configuration and still starts nothing.'

/** One action the tool exposes. */
export type ResAction =
  | 'list'
  | 'status'
  | 'open'
  | 'close'
  | 'reload'
  | 'search'
  | 'call'
  | 'mcp.start'
  | 'mcp.stop'
  | 'mcp.restart'
  | 'mcp.list'

/** Everything the tool reads from its owner. */
export interface ResToolDeps {
  /** Registry of admitted nodes. */
  readonly registry: NodeRegistry
  /** Sigil-side workspace mirror used only for scope expansion. */
  readonly catalog: WorkspaceCatalog
  /** Bounded fan-out configuration for action search. */
  readonly search: SearchFanoutConfig
  /** Live link for a node id, when one is attached. */
  readonly linkFor: (nodeId: string) => SigilLink | undefined
  /**
   * Arcanist's hook surface, when this deployment wants configuration hints.
   *
   * `open` reports the workspace the node registered and `close` ends the open
   * generation; both are no-ops for a deployment that passes nothing.
   */
  readonly hooks?: RemoteToolHooks
}

/** Internal per-node ordering for catalog-mutating workspace requests. */
interface ResToolRuntime extends ResToolDeps {
  serialize<T>(node: string, task: () => Promise<T>): Promise<T>
}

/**
 * Project wire metadata into the tool's JSON result.
 *
 * @param meta - registry metadata, generated from the protocol crate.
 * @returns a lossless JSON value.
 */
function jsonNode(meta: NodeMeta): JsonValue {
  return {
    node_id: meta.node_id,
    name: meta.name,
    os: meta.os,
    arch: meta.arch,
    status: meta.status,
    capabilities: [...meta.capabilities],
    // Shell entries are opaque to this slice. The cast steps around TypeScript's
    // interface-vs-index-signature rule — a generated interface is never
    // *provably* indexable, though the wire only carries plain JSON here — and
    // the host still validates the whole value against the declared schema.
    shells: meta.shells as unknown as JsonValue,
    last_seen: meta.last_seen,
    // The row carries what the registry already bounded: one summary line and
    // the address of the full text. A listing must stay one line per node, so
    // the description itself is only ever a read away.
    description_summary: meta.description_summary,
    description_resource: meta.description_resource,
  }
}

/**
 * Resolve one node name to its registry entry and live link.
 *
 * The order is the one the model can act on: unknown name, then offline, then a
 * registry entry that outlived its socket. None of the three falls back to this
 * machine.
 *
 * @param deps - registry and live links.
 * @param name - the node name taken from the path.
 * @returns the admitted node and the socket to send on.
 * @throws HarnessError `node_unknown` or `node_offline`.
 */
function resolveNode(
  deps: ResToolDeps,
  name: string,
): { readonly meta: NodeMeta; readonly link: SigilLink } {
  const meta = deps.registry.findByName(name)
  if (meta === undefined) fail('node_unknown', `no node is registered as ${name}`)
  if (meta.status !== 'online') fail('node_offline', `node ${name} is offline`)
  const link = deps.linkFor(meta.node_id)
  if (link === undefined) fail('node_offline', `node ${name} has no live link`)
  return { meta, link }
}

/**
 * Narrow one opaque node answer to a workspace descriptor.
 *
 * The node owns what a workspace is; this side only checks that the answer has
 * the shape the tool declares, so a half-formed descriptor is an upstream fault
 * rather than a row rendered with missing fields.
 *
 * @param raw - the node's `WorkspaceInfo`.
 * @param node - node name, for the failure message.
 * @returns the validated descriptor.
 * @throws HarnessError `upstream_error` when the answer is not one.
 */
function workspaceInfo(raw: unknown, node: string): WorkspaceInfo {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered a workspace request with ${detail}`)
  }
  function services(
    value: unknown,
  ): Array<{ server: string; status: 'stopped' | 'running' | 'degraded' }> {
    if (!Array.isArray(value)) malformed('no lsp/mcp array')
    const entries: unknown[] = value
    return entries.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        malformed('a malformed service')
      }
      const { server, status } = entry as Record<string, unknown>
      if (typeof server !== 'string' || server.length === 0) malformed('a service without a name')
      if (status !== 'stopped' && status !== 'running' && status !== 'degraded') {
        malformed('a service with an invalid status')
      }
      return { server, status }
    })
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    malformed('a non-object result')
  const { name, path, status, lsp, mcp } = raw as Record<string, unknown>
  if (typeof name !== 'string' || !isWorkspaceName(name)) malformed('no valid workspace name')
  if (typeof path !== 'string' || path.length === 0) malformed('no workspace path')
  if (status !== 'stopped' && status !== 'running' && status !== 'degraded') {
    malformed('an invalid workspace status')
  }
  return { name, path, status, lsp: services(lsp), mcp: services(mcp) }
}

/**
 * Narrow one `workspace.list` answer.
 * @param raw - the node's `WorkspaceListResult`.
 * @param node - node name, for the failure message.
 * @returns every workspace the node reported, in its order.
 * @throws HarnessError `upstream_error` when the answer is not a list result.
 */
function workspaceList(raw: unknown, node: string): WorkspaceInfo[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('upstream_error', `node ${node} answered workspace.list with a non-object result`)
  }
  const { workspaces } = raw as Record<string, unknown>
  if (!Array.isArray(workspaces)) {
    fail('upstream_error', `node ${node} answered workspace.list without a workspaces array`)
  }
  const entries: unknown[] = workspaces
  return entries.map((entry) => workspaceInfo(entry, node))
}

/**
 * Project one workspace into the tool's JSON result.
 *
 * The result carries the copyable `res://ws/<node>/<name>` address, because that
 * is the only spelling every later action and every `res://fs/<node>/ws/...`
 * file path is built from, plus the node's canonical root, its lifecycle, and
 * the names of the servers its configuration lists. It enumerates no tools and
 * no schemas: the workspace's surface is what the node reports, not what this
 * tool guesses.
 *
 * @param node - node name, for the address.
 * @param info - the validated descriptor.
 * @returns a lossless JSON value.
 */
function jsonWorkspace(node: string, info: WorkspaceInfo): JsonValue {
  return {
    uri: formatWorkspacePath({ node, name: info.name }),
    name: info.name,
    path: info.path,
    status: info.status,
    lsp: info.lsp.map((service) => ({ server: service.server, status: service.status })),
    mcp: info.mcp.map((service) => ({ server: service.server, status: service.status })),
  }
}

/**
 * Send one request to one node and hand back its raw answer.
 *
 * Every remote action is the same three steps — resolve the node, send one
 * request within that method's deadline, and re-raise a node failure with its
 * own code — so the narrowing of the answer stays in each caller that knows
 * which shape it asked for.
 *
 * @param deps - registry and live links.
 * @param node - node name taken from the path.
 * @param method - the wire method.
 * @param params - that method's parameters.
 * @param exec - the running call: its signal and, when known, its agent label.
 * @returns the node's answer, unvalidated.
 * @throws HarnessError the node's own code, or `node_unknown`/`node_offline`.
 */
async function requestNode(
  deps: ResToolDeps,
  node: string,
  method: string,
  params: unknown,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<unknown> {
  const { link } = resolveNode(deps, node)
  try {
    return await link.request(method, params, {
      deadlineMs: deadlineFor(method),
      signal: exec.signal,
      ...(exec.agent === undefined ? {} : { agent: exec.agent }),
    })
  } catch (error) {
    if (isSigilError(error)) {
      throw new SigilError(error.code, `${node}: ${error.message}`, {
        cause: error,
        data: error.data,
      })
    }
    throw error
  }
}

/** The relative deadline one wire method is sent with. */
function deadlineFor(method: string): number {
  if (method === METHOD_WORKSPACE_OPEN) return WORKSPACE_OPEN_DEADLINE_MS
  if (method === METHOD_MCP_START || method === METHOD_MCP_STOP || method === METHOD_MCP_RESTART) {
    return MCP_LIFECYCLE_DEADLINE_MS
  }
  if (method === METHOD_MCP_LIST || method === METHOD_MCP_DESCRIBE) return MCP_LIST_DEADLINE_MS
  if (method === METHOD_MCP_CALL) return MCP_CALL_DEADLINE_MS
  return WORKSPACE_DEADLINE_MS
}

/** Registry-only reads: everything, a name glob, or one exact node's metadata. */
function listNodes(deps: ResToolDeps, path: string): JsonValue {
  const selector = parseNodeListPath(path)
  if (selector === undefined) {
    fail(
      'path_invalid',
      `list accepts res://node, res://node/<name-glob>, or res://node/<name>/meta, not ${JSON.stringify(path)}`,
    )
  }
  if (selector.kind === 'meta') {
    const meta = deps.registry.findByName(selector.name)
    if (meta === undefined) fail('node_unknown', `no node is registered as ${selector.name}`)
    return { action: 'list', path, total: 1, nodes: [jsonNode(meta)] }
  }
  const nodes = deps.registry.list(selector.kind === 'glob' ? selector.glob : undefined)
  return {
    action: 'list',
    path,
    total: nodes.length,
    nodes: nodes.map(jsonNode),
  }
}

/**
 * List one node's workspaces, or exactly one of them, by asking that node.
 *
 * The collection is whatever the node holds at this moment: an empty one is a
 * successful answer with no rows, not a failure, because a node with nothing
 * open is a normal node. Both selectors become the same `workspace.list`
 * request and are filtered here — the node has no per-name list method, and
 * inventing one here would put a second, divergent workspace view in the
 * protocol.
 *
 * @param deps - registry and live links.
 * @param path - `res://ws/<node>` or `res://ws/<node>/<workspace>/meta`.
 * @param exec - the running call.
 * @returns the collection result, filtered for the meta selector.
 */
async function listWorkspaces(
  deps: ResToolRuntime,
  path: string,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const selector = parseWorkspaceListPath(path)
  if (selector === undefined) {
    fail(
      'path_invalid',
      `list accepts res://ws/<node> or res://ws/<node>/<workspace>/meta, not ${JSON.stringify(path)}`,
    )
  }
  return deps.serialize(selector.node, async () => {
    const nodeId = resolveNode(deps, selector.node).meta.node_id
    const workspaces = workspaceList(
      await requestNode(deps, selector.node, METHOD_WORKSPACE_LIST, {}, exec),
      selector.node,
    )
    deps.catalog.replace(selector.node, nodeId, workspaces)
    if (selector.kind === 'meta') {
      const info = workspaces.find((workspace) => workspace.name === selector.name)
      if (info === undefined) {
        fail('ws_unknown', `node ${selector.node} has no workspace ${selector.name}`)
      }
      return {
        action: 'list',
        path,
        total: 1,
        workspaces: [jsonWorkspace(selector.node, info)],
      }
    }
    return {
      action: 'list',
      path,
      total: workspaces.length,
      workspaces: workspaces.map((info) => jsonWorkspace(selector.node, info)),
    }
  })
}

/** Ping one online node, then report its current metadata. */
async function statusNode(
  deps: ResToolDeps,
  path: string,
  signal: AbortSignal,
): Promise<JsonValue> {
  const name = parseNodeStatusPath(path)
  if (name === undefined) {
    fail(
      'path_invalid',
      `status accepts res://node/<exact-name>/status or res://ws/<node>/<workspace>/status, not ${JSON.stringify(path)}`,
    )
  }
  const { meta, link } = resolveNode(deps, name)
  try {
    await link.ping(NODE_PING_DEADLINE_MS, signal)
  } catch (error) {
    if (isSigilError(error)) fail(error.code, `${name}: ${error.message}`)
    throw error
  }
  // The response frame already refreshed `last_seen` through the link, which is
  // the only writer allowed to do it: it holds the admission fence.
  const current = deps.registry.get(meta.node_id) ?? meta
  return { action: 'status', path, node: jsonNode(current) }
}

/**
 * Report one workspace's lifecycle by asking the node that owns it.
 * @param deps - registry and live links.
 * @param path - `res://ws/<node>/<workspace>/status`.
 * @param exec - the running call.
 * @returns the workspace descriptor, in the node's spelling.
 */
async function statusWorkspace(
  deps: ResToolDeps,
  path: string,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = parseWorkspaceStatusPath(path)
  if (ref === undefined) {
    fail(
      'path_invalid',
      `status accepts res://ws/<node>/<workspace>/status, not ${JSON.stringify(path)}`,
    )
  }
  const info = workspaceInfo(
    await requestNode(deps, ref.node, METHOD_WORKSPACE_STATUS, { name: ref.name }, exec),
    ref.node,
  )
  return {
    action: 'status',
    path,
    workspace: jsonWorkspace(ref.node, info),
  }
}

/**
 * Close or reload exactly one workspace.
 *
 * Both take the same address — `res://ws/<node>/<workspace>`, with nothing after
 * the name — because both act on one workspace that already exists; `open` is
 * the action that names a root instead. After a close the node answers
 * `ws_unknown` for that name, and this side reports that code unchanged rather
 * than pretending the workspace is merely stopped.
 *
 * @param action - `close` or `reload`.
 * @param deps - registry and live links.
 * @param path - the workspace address.
 * @param exec - the running call.
 * @returns the descriptor the node reported after the change.
 */
async function changeWorkspace(
  action: 'close' | 'reload',
  deps: ResToolRuntime,
  path: string,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = parseWorkspacePath(path)
  if (ref === undefined) {
    fail(
      'path_invalid',
      `${action} accepts exactly one workspace, res://ws/<node>/<workspace>, not ${JSON.stringify(path)}`,
    )
  }
  const method = action === 'close' ? METHOD_WORKSPACE_CLOSE : METHOD_WORKSPACE_RELOAD
  return deps.serialize(ref.node, async () => {
    const nodeId = resolveNode(deps, ref.node).meta.node_id
    const info = workspaceInfo(
      await requestNode(deps, ref.node, method, { name: ref.name }, exec),
      ref.node,
    )
    if (action === 'close') {
      deps.catalog.remove(ref.node, ref.name)
      // A close ends the open generation: probes still running for it are
      // invalidated, while every group already appended stays delivered, so a
      // later re-open does not repeat one, and a reload — which shares the
      // generation — never repeats one either.
      deps.hooks?.workspaceClosed(nodeId, ref.name)
    } else {
      deps.catalog.upsert(ref.node, nodeId, info)
    }
    return {
      action,
      path,
      workspace: jsonWorkspace(ref.node, info),
    }
  })
}

/**
 * Parse the `ws` a `mcp.*` action names.
 *
 * It is the same exact workspace address `close` and `reload` take, so one
 * spelling selects one workspace on one node and nothing here can drift to a
 * different node or a glob.
 *
 * @param action - the action name, for the failure text.
 * @param ws - the model-supplied address.
 * @returns the parsed node and workspace.
 */
function mcpWorkspace(action: string, ws: unknown): WorkspaceRef {
  if (typeof ws !== 'string') {
    fail('bad_frame', `${action} needs ws as res://ws/<node>/<workspace>`)
  }
  const ref = parseWorkspacePath(ws)
  if (ref === undefined) {
    fail(
      'path_invalid',
      `${action} accepts exactly one workspace, res://ws/<node>/<workspace>, not ${JSON.stringify(ws)}`,
    )
  }
  return ref
}

/**
 * Read the optional `servers` selector.
 *
 * Omitted means every configured server, and an empty array means none — the
 * two are different requests, so the field is forwarded only when supplied.
 * Every name must be addressable as a `res://mcp` segment; the node remains the
 * authority on whether that server is configured.
 *
 * @param action - the action name, for the failure text.
 * @param servers - the model-supplied selector.
 * @returns the selector, or undefined when omitted.
 */
function mcpServerSelection(action: string, servers: unknown): readonly string[] | undefined {
  if (servers === undefined) return undefined
  if (!Array.isArray(servers)) {
    fail(
      'bad_frame',
      `${action} servers must be an array of MCP server names, or omitted to select every server`,
    )
  }
  const names: string[] = []
  for (const server of servers) {
    if (typeof server !== 'string' || !isMcpServerName(server)) {
      fail(
        'bad_frame',
        `${action} servers must be MCP server names — lowercase letters, digits, ".", "_" and "-" — not ${JSON.stringify(server)}`,
      )
    }
    names.push(server)
  }
  return names
}

/** Build one `McpServersParams` payload, including an explicitly empty selection. */
function mcpServersParams(
  workspace: string,
  servers: readonly string[] | undefined,
): McpServersParams {
  return { workspace, ...(servers === undefined ? {} : { servers: [...servers] }) }
}

/** Narrow one `McpLifecycleResult` to the states the model is shown. */
function serverStates(action: string, raw: unknown): JsonValue {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('servers' in raw) ||
    !Array.isArray(raw.servers)
  ) {
    fail('upstream_error', `${action} answer is not a server-state list`)
  }
  const states: JsonValue[] = raw.servers.map((entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('server' in entry) ||
      !('status' in entry) ||
      typeof entry.server !== 'string' ||
      typeof entry.status !== 'string'
    ) {
      fail('upstream_error', `${action} answer has a malformed server state`)
    }
    const error = 'error' in entry ? entry.error : undefined
    return {
      server: entry.server,
      status: entry.status,
      ...(error === undefined ? {} : { error: error as JsonValue }),
    }
  })
  return states
}

/**
 * Project one native MCP tool into the compact catalog entry.
 *
 * Only the copyable address, the tool's own name and its short description
 * travel here; the full `inputSchema` stays behind the exact address so a list
 * never carries every schema.
 */
function projectMcpTool(ref: WorkspaceRef, server: string, raw: unknown): JsonValue {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('name' in raw) ||
    typeof raw.name !== 'string' ||
    raw.name.length === 0
  ) {
    fail('upstream_error', `mcp.list answer has a tool without a name on ${server}`)
  }
  const description = 'description' in raw ? raw.description : undefined
  if (description !== undefined && typeof description !== 'string') {
    fail('upstream_error', `mcp.list answer has a non-string description for ${server}/${raw.name}`)
  }
  return {
    address: formatMcpToolPath({
      node: ref.node,
      workspace: ref.name,
      server,
      tool: raw.name,
    }),
    name: raw.name,
    ...(description === undefined ? {} : { description }),
  }
}

/** An MCP answer the model reads as an object, never as a stringified copy. */
function mcpObject(what: string, path: string, raw: unknown): JsonValue {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('upstream_error', `${what} ${path} answer is not a JSON object`)
  }
  return raw as unknown as JsonValue
}

/** Start, stop or restart the selected servers of exactly one workspace. */
async function mcpLifecycle(
  action: 'mcp.start' | 'mcp.stop' | 'mcp.restart',
  deps: ResToolDeps,
  ws: unknown,
  servers: unknown,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = mcpWorkspace(action, ws)
  const selected = mcpServerSelection(action, servers)
  const method =
    action === 'mcp.start'
      ? METHOD_MCP_START
      : action === 'mcp.stop'
        ? METHOD_MCP_STOP
        : METHOD_MCP_RESTART
  const raw = await requestNode(deps, ref.node, method, mcpServersParams(ref.name, selected), exec)
  return {
    action,
    ws: formatWorkspacePath(ref),
    servers: serverStates(action, raw),
  }
}

/**
 * Enumerate the selected running servers' tools as the compact catalog.
 *
 * Nothing is started here: an unstarted server answers `mcp_unavailable`, and
 * the node owns that decision. An empty tool list is a successful enumeration,
 * not a failure and not a reason to guess at other servers.
 */
async function listMcpTools(
  deps: ResToolDeps,
  ws: unknown,
  servers: unknown,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = mcpWorkspace('mcp.list', ws)
  const selected = mcpServerSelection('mcp.list', servers)
  const raw = await requestNode(
    deps,
    ref.node,
    METHOD_MCP_LIST,
    mcpServersParams(ref.name, selected),
    exec,
  )
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('servers' in raw) ||
    !Array.isArray(raw.servers)
  ) {
    fail('upstream_error', 'mcp.list answer is not a server catalog')
  }
  const catalogs: JsonValue[] = raw.servers.map((entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('server' in entry) ||
      typeof entry.server !== 'string'
    ) {
      fail('upstream_error', 'mcp.list answer has a malformed server catalog')
    }
    const server = entry.server
    if (!isMcpServerName(server)) {
      fail(
        'upstream_error',
        `mcp.list answer names server ${JSON.stringify(server)}, which no res://mcp address can carry`,
      )
    }
    const tools = 'tools' in entry ? entry.tools : undefined
    if (!Array.isArray(tools)) {
      fail('upstream_error', `mcp.list answer has no tool list for ${server}`)
    }
    const projected: JsonValue[] = tools.map((tool: unknown) => projectMcpTool(ref, server, tool))
    return { server, tools: projected }
  })
  return { action: 'mcp.list', ws: formatWorkspacePath(ref), servers: catalogs }
}

/**
 * Read one exact tool's full native description.
 *
 * The detail is whatever this instance already enumerated: a server that is not
 * running (or has not been enumerated) is `mcp_unavailable`, and a name the
 * catalog does not contain is `path_invalid`. No placeholder schema is built.
 */
async function describeMcpTool(
  deps: ResToolDeps,
  path: string,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = parseMcpToolPath(path)
  if (ref === undefined) {
    fail(
      'path_invalid',
      `list accepts one exact MCP tool, res://mcp/<node>/<workspace>/<server>/<tool>, not ${JSON.stringify(path)}`,
    )
  }
  const params: McpToolParams = {
    workspace: ref.workspace,
    server: ref.server,
    tool: ref.tool,
  }
  const raw = await requestNode(deps, ref.node, METHOD_MCP_DESCRIBE, params, exec)
  return mcpObject('mcp.describe', path, raw)
}

/**
 * Execute one exact tool and return the server's own result object.
 *
 * `isError` inside that object is a successful RPC result — the server ran and
 * reported a tool failure — so it is returned untouched. Only a protocol or
 * transport failure becomes a tool error here.
 */
async function callMcpTool(
  deps: ResToolDeps,
  path: string,
  argumentsValue: unknown,
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const ref = parseMcpToolPath(path)
  if (ref === undefined) {
    fail(
      'path_invalid',
      `call accepts one exact MCP tool, res://mcp/<node>/<workspace>/<server>/<tool>, not ${JSON.stringify(path)}`,
    )
  }
  let toolArguments: Record<string, unknown>
  if (argumentsValue === undefined) {
    toolArguments = {}
  } else if (
    typeof argumentsValue === 'object' &&
    argumentsValue !== null &&
    !Array.isArray(argumentsValue)
  ) {
    toolArguments = argumentsValue as Record<string, unknown>
  } else {
    fail('bad_frame', 'call arguments must be a JSON object')
  }
  const params: McpCallParams = {
    workspace: ref.workspace,
    server: ref.server,
    tool: ref.tool,
    arguments: toolArguments,
  }
  const raw = await requestNode(deps, ref.node, METHOD_MCP_CALL, params, exec)
  return mcpObject('mcp.call', path, raw)
}

/**
 * Register one workspace root on a node.
 *
 * The path is the root as an absolute `res://fs/<node>/abs/...` address: a
 * workspace-relative path cannot name a root, because it presupposes the
 * workspace it would create. The optional name is validated here as a resource
 * name, since it is what every later `res://ws` address is built from; the node
 * remains the authority on whether it is already taken (`ws_name_taken`) or that
 * root already has one (`ws_path_taken`).
 *
 * @param deps - registry and live links.
 * @param args - `path` and the optional `name`.
 * @param exec - the running call.
 * @returns the registered workspace, plus the explicit start hint.
 */
async function openWorkspace(
  deps: ResToolRuntime,
  args: { readonly path: string; readonly name?: string },
  exec: { readonly signal: AbortSignal; readonly agent: string | undefined },
): Promise<JsonValue> {
  const parsed = parseFsPath(args.path)
  if (!parsed.ok) fail('path_invalid', `open ${parsed.detail}`)
  if (parsed.target.workspace !== undefined) {
    fail(
      'path_invalid',
      `open needs the workspace root as an absolute path, res://fs/<node>/abs/<absolute-directory>, not the workspace-relative ${JSON.stringify(args.path)}`,
    )
  }
  if (args.name !== undefined && !isWorkspaceName(args.name)) {
    fail(
      'bad_frame',
      `name must be a workspace name — lowercase letters, digits, ".", "_" and "-" — because it is addressed as res://ws/<node>/<name>, not ${JSON.stringify(args.name)}`,
    )
  }
  return deps.serialize(parsed.target.node, async () => {
    const resolved = resolveNode(deps, parsed.target.node)
    const info = workspaceInfo(
      await requestNode(
        deps,
        parsed.target.node,
        METHOD_WORKSPACE_OPEN,
        {
          path: parsed.target.path,
          ...(args.name === undefined ? {} : { name: args.name }),
        },
        exec,
      ),
      parsed.target.node,
    )
    deps.catalog.upsert(parsed.target.node, resolved.meta.node_id, info)
    // Arcanist may suggest a configuration in the agent's own conversation. It is
    // fire-and-forget: the registered workspace is the answer, and a hint that is
    // slow, absent or fails changes nothing about it.
    if (exec.agent !== undefined) {
      deps.hooks?.workspaceOpened({
        agentId: exec.agent,
        node: parsed.target.node,
        nodeId: resolved.meta.node_id,
        link: resolved.link,
        workspace: info.name,
        root: info.path,
      })
    }
    return {
      action: 'open',
      path: args.path,
      workspace: jsonWorkspace(parsed.target.node, info),
      start_hint: WORKSPACE_START_HINT,
    }
  })
}

/**
 * Build the `res` tool definition.
 * @param deps - registry and live links.
 */
export function createResTool(deps: ResToolDeps): ToolDefinition {
  const queues = new Map<string, Promise<void>>()
  const runtime: ResToolRuntime = {
    ...deps,
    async serialize<T>(node: string, task: () => Promise<T>): Promise<T> {
      const previous = queues.get(node) ?? Promise.resolve()
      const run = previous.then(task)
      const tail = run.then(
        () => undefined,
        () => undefined,
      )
      queues.set(node, tail)
      try {
        return await run
      } finally {
        if (queues.get(node) === tail) queues.delete(node)
      }
    },
  }
  return defineTool({
    name: RES_TOOL_NAME,
    description:
      'Address remote nodes and workspaces. action "list" reads res://node, res://node/<name-glob>, res://node/<name>/meta, res://ws/<node>, res://ws/<node>/<workspace>/meta, or one exact MCP tool description at res://mcp/<node>/<workspace>/<server>/<tool>. Every node row carries description_summary and description_resource and never the full description: read that address with the read tool. action "status" pings one node or reads one workspace lifecycle. action "open" registers an absolute workspace root without starting LSP/MCP; action "close" and "reload" accept res://ws/<node>/<workspace>. action "search" fans glob or grep out over an explicit res://fs scope or scope array, with bounded machines, roots, concurrency, and deadline. actions "mcp.start", "mcp.stop" and "mcp.restart" control one workspace\'s configured MCP servers, and "mcp.list" enumerates the tools of its running servers; none of them starts a server implicitly. action "call" executes one exact MCP tool address and returns the server\'s own result object. Workspace answers always come from the node; sigil keeps a name/root mirror only for scope expansion. Nothing executes or searches on the local machine.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [
          'list',
          'status',
          'open',
          'close',
          'reload',
          'search',
          'mcp.start',
          'mcp.stop',
          'mcp.restart',
          'mcp.list',
          'call',
        ],
        description:
          "list for the node registry, one node's workspaces, or one exact MCP tool description; status to ping one node or read one workspace's lifecycle; open to register a workspace root; close or reload one workspace; search to fan out over an explicit scope; mcp.start, mcp.stop or mcp.restart to control one workspace's MCP servers; mcp.list to enumerate their running tools; call to execute one exact MCP tool.",
      },
      path: {
        type: 'string',
        description:
          'Required for list, status, open, close, reload and call: res://node, res://node/<name-glob>, res://node/<name>/meta, res://ws/<node> or res://ws/<node>/<workspace>/meta for list; res://mcp/<node>/<workspace>/<server>/<tool> for a full tool description and for call; res://node/<exact-name>/status or res://ws/<node>/<workspace>/status for status; res://fs/<node>/abs/<absolute-directory> for open; res://ws/<node>/<workspace> for close and reload.',
      },
      ws: {
        type: 'string',
        description:
          'mcp.start, mcp.stop, mcp.restart and mcp.list only, required: exactly one workspace address, res://ws/<node>/<workspace>.',
      },
      servers: {
        type: 'array',
        items: { type: 'string' },
        description:
          'mcp.start, mcp.stop, mcp.restart and mcp.list only: MCP server names to select. Omit it to select every configured server; pass an empty array to select none.',
      },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'call only: the JSON object passed to the MCP tool unchanged; defaults to {}.',
      },
      scope: {
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        description:
          'search only, required: one res://fs/<node>/ws/<workspace>/<path> or exact abs root, or an array of them. Only node and workspace segments may contain * or ? wildcards.',
      },
      pattern: {
        type: 'string',
        description: 'search only: the glob pattern or per-line regular expression.',
      },
      kind: {
        type: 'string',
        enum: ['glob', 'grep'],
        description: 'search only: search form; defaults to grep.',
      },
      mode: {
        type: 'string',
        enum: ['matches', 'count'],
        description:
          'search only: return merged matches or one count per root; defaults to matches.',
      },
      include: {
        type: 'string',
        description: 'grep search only: optional root-relative file glob.',
      },
      ignore_case: {
        type: 'boolean',
        description: 'grep search only: use Unicode simple case folding; defaults to false.',
      },
      limit: {
        type: 'number',
        description: 'search only: optionally tighten the distinct-machine cap; never raises it.',
      },
      name: {
        type: 'string',
        description:
          'open only: the workspace name to register, if the node\'s derived name is not the one to use. Must be a resource name (lowercase letters, digits, ".", "_", "-").',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: (args) =>
      args.action === 'list' || args.action === 'search' || args.action === 'mcp.list',
    async execute(args, exec) {
      const { path } = args
      const call = {
        signal: exec.signal,
        agent: exec.agent === undefined ? undefined : String(exec.agent.id),
      }
      if (args.action === 'search') {
        if (typeof args.scope !== 'string' && !Array.isArray(args.scope)) {
          fail('bad_frame', 'search needs scope as a res://fs address or an array of addresses')
        }
        if (typeof args.pattern !== 'string') fail('bad_frame', 'search needs a pattern')
        return executeSearchFanout(
          runtime,
          deps.search,
          {
            scope: args.scope,
            pattern: args.pattern,
            kind: args.kind,
            mode: args.mode,
            include: args.include,
            ignore_case: args.ignore_case,
            limit: args.limit,
          },
          call,
        )
      }
      if (
        args.action === 'mcp.start' ||
        args.action === 'mcp.stop' ||
        args.action === 'mcp.restart'
      ) {
        return mcpLifecycle(args.action, deps, args.ws, args.servers, call)
      }
      if (args.action === 'mcp.list') return listMcpTools(deps, args.ws, args.servers, call)
      if (args.action === 'call') {
        if (typeof path !== 'string') {
          fail('bad_frame', 'call needs path as res://mcp/<node>/<workspace>/<server>/<tool>')
        }
        return callMcpTool(deps, path, args.arguments, call)
      }
      if (typeof path !== 'string') fail('bad_frame', `${args.action} needs path`)
      if (args.action === 'open') return openWorkspace(runtime, { path, name: args.name }, call)
      if (args.action === 'close' || args.action === 'reload') {
        return changeWorkspace(args.action, runtime, path, call)
      }
      if (
        args.action === 'list' &&
        (path === RES_MCP_ROOT || path.startsWith(`${RES_MCP_ROOT}/`))
      ) {
        return describeMcpTool(deps, path, call)
      }
      // The namespace decides the resource family before the action does: a
      // `res://ws` path is never a node query and a `res://node` path is never a
      // workspace query, so neither can be answered by the wrong authority.
      if (path === RES_WS_ROOT || path.startsWith(`${RES_WS_ROOT}/`)) {
        return args.action === 'list'
          ? listWorkspaces(runtime, path, call)
          : statusWorkspace(deps, path, call)
      }
      if (args.action === 'list') return listNodes(deps, path)
      return statusNode(deps, path, call.signal)
    },
  })
}
