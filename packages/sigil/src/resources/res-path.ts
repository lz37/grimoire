/**
 * Canonical `res://node`, `res://ws` and `res://mcp` resources, and name
 * globbing.
 *
 * A node exposes three resources, and the path says which one is meant:
 * `res://node/<name>/meta` is registry metadata, `res://node/<name>/status` is
 * liveness proven by a real `node.ping`, and `res://node/<name>/description` is
 * the node-provided notes text. Bare `res://node` and
 * `res://node/<name-glob>` remain valid `list` selectors, so a bare name segment
 * is always a glob and never an implicit alias for any of the three — a path
 * whose meaning depends on which action received it is how tools rot.
 *
 * A workspace exposes the same shape under its own root: `res://ws/<node>` is
 * that node's workspace collection, `res://ws/<node>/<workspace>` is one
 * workspace (the address `close` and `reload` take), `.../<workspace>/meta` is
 * its descriptor for `list`, and `.../<workspace>/status` is its lifecycle
 * resource for `status`. Nothing under `res://ws` is cached here: every one of
 * these paths becomes one `workspace.*` request, so a node that restarted
 * answers with the list it has now, not with what this process remembered.
 *
 * Node and workspace names come from one authority (`NODE_NAME_REGEX`,
 * generated from the protocol crate) so the registry, the wire handshake, and
 * these paths can never disagree about what a legal name is.
 *
 * An MCP tool is addressed under the node and workspace that own the server:
 * `res://mcp/<node>/<workspace>/<server>/<tool>`, with nothing after the tool
 * name. The first three segments carry the same resource-name alphabet; the
 * tool segment is percent-encoded because MCP tool names are not limited to it
 * (a name may contain spaces, slashes, `%`, `?` or `#`), and only that segment
 * is decoded. The address is the one spelling a discovered tool is reported
 * with, so a model copies it back into `list` or `call` without re-quoting.
 */
import { NODE_NAME_REGEX } from '#sigil/protocol.gen'

/** Root of the registry-only node namespace. */
export const RES_NODE_ROOT = 'res://node'

/** Root of the workspace namespace. */
export const RES_WS_ROOT = 'res://ws'

/** Root of the MCP tool namespace. */
export const RES_MCP_ROOT = 'res://mcp'

/** Trailing segment selecting one node's registry metadata. */
export const NODE_META_SUFFIX = 'meta'

/** Trailing segment selecting one node's liveness resource. */
export const NODE_STATUS_SUFFIX = 'status'

/** Trailing segment selecting one node's description text. */
export const NODE_DESCRIPTION_SUFFIX = 'description'

/** Trailing segment selecting one workspace's descriptor. */
export const WORKSPACE_META_SUFFIX = 'meta'

/** Trailing segment selecting one workspace's lifecycle resource. */
export const WORKSPACE_STATUS_SUFFIX = 'status'

const NAME = new RegExp(NODE_NAME_REGEX)
const PREFIX = `${RES_NODE_ROOT}/`
const WS_PREFIX = `${RES_WS_ROOT}/`
const MCP_PREFIX = `${RES_MCP_ROOT}/`

/** Name globs add only `*` and `?` to the legal name alphabet. */
const GLOB = /^[a-z0-9._*?-]+$/

/** What a `list` path selects. */
export type NodeListSelector =
  | { readonly kind: 'all' }
  | { readonly kind: 'glob'; readonly glob: string }
  | { readonly kind: 'meta'; readonly name: string }

/** What a `list` path under the workspace root selects. */
export type WorkspaceListSelector =
  | { readonly kind: 'collection'; readonly node: string }
  | { readonly kind: 'meta'; readonly node: string; readonly name: string }

/** One exactly-named node, addressed for its description text. */
export interface NodeDescriptionRef {
  /** Registry name of the node whose description is meant. */
  readonly name: string
}

/** One exactly-named workspace on one exactly-named node. */
export interface WorkspaceRef {
  /** Registry name of the node that owns the workspace. */
  readonly node: string
  /** Workspace name, unique within that node. */
  readonly name: string
}

/** One exactly-named MCP tool on one workspace-owned server. */
export interface McpToolRef {
  /** Registry name of the node that owns the workspace. */
  readonly node: string
  /** Workspace name, unique within that node. */
  readonly workspace: string
  /** MCP server name as the workspace configuration declares it. */
  readonly server: string
  /** Tool name as the server reports it, decoded from the address segment. */
  readonly tool: string
}

/** Whether the value is a legal registry name. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
}

/**
 * Whether the value is a legal name glob.
 *
 * A glob is the registry name alphabet plus `*` (any run) and `?` (one
 * character), which is the same alphabet {@link nodeNameMatcher} compiles and
 * the same one a search scope accepts in its node and workspace segments. A
 * lone `.` or `..` is never a name, so it is never a glob either.
 *
 * @param value - the candidate glob.
 * @returns whether it can be matched against registry and workspace names.
 */
export function isNameGlob(value: string): boolean {
  return GLOB.test(value) && value !== '.' && value !== '..'
}

/**
 * Whether the value is a legal workspace name.
 *
 * A workspace name is a resource segment: it appears in `res://ws/<node>/<name>`
 * and in `res://fs/<node>/ws/<name>/...`, so it shares the one alphabet the
 * protocol crate generates for resource names. Sharing the rule is the point —
 * a second, looser grammar here would mint addresses this side could not parse
 * back, and a stricter one would make a node's own name unreachable.
 *
 * @param value - the candidate workspace name.
 * @returns whether it can appear as a workspace segment.
 */
export function isWorkspaceName(value: string): boolean {
  return NAME.test(value) && value !== '.' && value !== '..'
}

/**
 * Whether the value is a legal MCP server name.
 *
 * A server is one resource-name segment in a `res://mcp` address, so it uses
 * the same alphabet as a node or workspace name; `.` and `..` are never names.
 *
 * @param value - candidate server name.
 * @returns whether it can be addressed as `res://mcp/.../<server>/<tool>`.
 */
export function isMcpServerName(value: string): boolean {
  return NAME.test(value) && value !== '.' && value !== '..'
}

/**
 * Split a path under one resource root into non-empty, non-traversal segments.
 * @param prefix - the root plus its trailing slash, e.g. `res://ws/`.
 * @param path - candidate path.
 * @returns the segments, or undefined when the path is outside the root.
 */
function segmentsUnder(prefix: string, path: string, allowDotTool = false): string[] | undefined {
  if (!path.startsWith(prefix)) return undefined
  const segments = path.slice(prefix.length).split('/')
  for (const [index, segment] of segments.entries()) {
    const dotTool =
      allowDotTool && index === segments.length - 1 && (segment === '.' || segment === '..')
    if (segment.length === 0 || (!dotTool && (segment === '.' || segment === '..')))
      return undefined
  }
  return segments
}

/**
 * Parse a `list` path.
 * @param path - `res://node`, `res://node/<name-glob>`, or `res://node/<name>/meta`.
 * @returns the selector, or undefined for any other path.
 */
export function parseNodeListPath(path: string): NodeListSelector | undefined {
  if (path === RES_NODE_ROOT) return { kind: 'all' }
  const segments = segmentsUnder(PREFIX, path)
  if (segments === undefined) return undefined
  if (segments.length === 1) {
    const [glob] = segments
    return GLOB.test(glob) ? { kind: 'glob', glob } : undefined
  }
  if (segments.length === 2) {
    const [name, suffix] = segments
    return suffix === NODE_META_SUFFIX && isNodeName(name) ? { kind: 'meta', name } : undefined
  }
  return undefined
}

/**
 * Parse a `status` path, which names exactly one node's liveness resource.
 * @param path - `res://node/<exact-name>/status`.
 * @returns the name, or undefined for any other path (wildcards included).
 */
export function parseNodeStatusPath(path: string): string | undefined {
  const segments = segmentsUnder(PREFIX, path)
  if (segments === undefined || segments.length !== 2) return undefined
  const [name, suffix] = segments
  if (suffix !== NODE_STATUS_SUFFIX || !isNodeName(name)) return undefined
  return name
}

/**
 * Parse the description resource of exactly one node.
 *
 * `res://node/<name>/description` is the full node-provided notes text, not a
 * registry snapshot: it is served from the registry entry the handshake left
 * behind, so a node that is offline still answers. Nothing may follow the
 * suffix — the two-segment shape is the whole address, and `segmentsUnder`
 * already refuses `.`/`..` or an empty segment, so traversal cannot name a
 * different node's text.
 *
 * @param path - `res://node/<exact-name>/description`.
 * @returns the node, or undefined for any other path (globs included).
 */
export function parseNodeDescriptionPath(path: string): NodeDescriptionRef | undefined {
  const segments = segmentsUnder(PREFIX, path)
  if (segments === undefined || segments.length !== 2) return undefined
  const [name, suffix] = segments
  if (suffix !== NODE_DESCRIPTION_SUFFIX || !isNodeName(name)) return undefined
  return { name }
}

/**
 * Address one node's description the way a caller writes it.
 *
 * The inverse of {@link parseNodeDescriptionPath}. Node metadata no longer
 * carries this address: `node.describe` answers the full prose as fields, so a
 * consumer constructs the path only when it deliberately wants the `res://`
 * form.
 *
 * @param name - the node's registry name.
 * @returns the `res://node/<name>/description` spelling.
 */
export function formatNodeDescriptionPath(name: string): string {
  return `${RES_NODE_ROOT}/${name}/${NODE_DESCRIPTION_SUFFIX}`
}

/**
 * Parse a `list` path under the workspace root.
 * @param path - `res://ws/<node>` or `res://ws/<node>/<workspace>/meta`.
 * @returns the selector, or undefined for any other path (globs included).
 */
export function parseWorkspaceListPath(path: string): WorkspaceListSelector | undefined {
  const segments = segmentsUnder(WS_PREFIX, path)
  if (segments === undefined) return undefined
  const [node, name, suffix] = segments
  if (!isNodeName(node)) return undefined
  if (segments.length === 1) return { kind: 'collection', node }
  if (segments.length === 3 && isWorkspaceName(name) && suffix === WORKSPACE_META_SUFFIX) {
    return { kind: 'meta', node, name }
  }
  return undefined
}

/**
 * Parse one exactly-named workspace, the address `close` and `reload` take.
 * @param path - `res://ws/<node>/<workspace>`, with nothing after the name.
 * @returns the node and workspace, or undefined for any other path.
 */
export function parseWorkspacePath(path: string): WorkspaceRef | undefined {
  const segments = segmentsUnder(WS_PREFIX, path)
  if (segments === undefined || segments.length !== 2) return undefined
  const [node, name] = segments
  if (!isNodeName(node) || !isWorkspaceName(name)) return undefined
  return { node, name }
}

/**
 * Parse a `status` path, which names exactly one workspace's lifecycle resource.
 * @param path - `res://ws/<node>/<workspace>/status`.
 * @returns the node and workspace, or undefined for any other path.
 */
export function parseWorkspaceStatusPath(path: string): WorkspaceRef | undefined {
  const segments = segmentsUnder(WS_PREFIX, path)
  if (segments === undefined || segments.length !== 3) return undefined
  const [node, name, suffix] = segments
  if (!isNodeName(node) || !isWorkspaceName(name)) return undefined
  if (suffix !== WORKSPACE_STATUS_SUFFIX) return undefined
  return { node, name }
}

/**
 * Address one workspace the way the model writes it.
 *
 * The inverse of the parsers above, for results and for nothing else: a result
 * carries this string so the model can copy one address into `status`, `close`,
 * `reload`, or a `res://fs/<node>/ws/<name>/...` file path without inventing a
 * second spelling.
 *
 * @param ref - the node and workspace name.
 * @returns the `res://ws/<node>/<name>` spelling.
 */
export function formatWorkspacePath(ref: WorkspaceRef): string {
  return `${RES_WS_ROOT}/${ref.node}/${ref.name}`
}

/**
 * Decode one percent-encoded MCP tool segment.
 *
 * Only the tool segment is encoded: node, workspace and server names are
 * resource names, while a tool name may contain anything the server chose. A
 * malformed escape, an empty name, `.`/`..`, or an embedded NUL is rejected
 * rather than repaired, so a bad address never silently names another tool.
 *
 * @param segment - the raw fourth segment.
 * @returns the decoded tool name, or undefined when the segment is not one.
 */
function decodeMcpToolName(segment: string): string | undefined {
  let name: string
  try {
    name = decodeURIComponent(segment)
  } catch {
    return undefined
  }
  if (name.length === 0) return undefined
  if (name.includes('\0')) return undefined
  return name
}

/**
 * Parse one exact MCP tool address.
 * @param path - `res://mcp/<node>/<workspace>/<server>/<tool>`, with nothing after the tool.
 * @returns the decoded reference, or undefined for any other path.
 */
export function parseMcpToolPath(path: string): McpToolRef | undefined {
  const segments = segmentsUnder(MCP_PREFIX, path, true)
  if (segments === undefined || segments.length !== 4) return undefined
  const [node, workspace, server, encoded] = segments
  if (!isNodeName(node) || !isWorkspaceName(workspace) || !isMcpServerName(server)) {
    return undefined
  }
  const tool = decodeMcpToolName(encoded)
  if (tool === undefined) return undefined
  return { node, workspace, server, tool }
}

/**
 * Address one MCP tool the way the model writes it.
 *
 * The tool segment is percent-encoded, so a name containing spaces, `/`, `%`,
 * `?` or `#` still reads back unchanged. The address is what `mcp.list`
 * reports, so the model can copy it into `list` or `call` as-is.
 *
 * @param ref - the node, workspace, server and tool name.
 * @returns the `res://mcp/<node>/<workspace>/<server>/<tool>` spelling.
 */
export function formatMcpToolPath(ref: McpToolRef): string {
  return `${RES_MCP_ROOT}/${ref.node}/${ref.workspace}/${ref.server}/${encodeURIComponent(ref.tool)}`
}

/** Compile a name glob into an anchored matcher (`*` any run, `?` one char). */
export function nodeNameMatcher(glob: string): (name: string) => boolean {
  let source = '^'
  for (const char of glob) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  const pattern = new RegExp(`${source}$`)
  return (name: string) => pattern.test(name)
}
