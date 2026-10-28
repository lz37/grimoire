/**
 * The one model-visible `res` tool for this slice.
 *
 * Every action reads a canonical resource: `res://node` and
 * `res://node/<name-glob>` for the registry listing, `res://node/<name>/meta`
 * for one node's metadata, and `res://node/<name>/status` for one node's
 * liveness. The distinction that matters is inside the data, not the path: the
 * listing and `meta` answer from memory only, while `status` proves the node is
 * alive by driving a real `node.ping` request/response before reporting it. A
 * registry entry can outlive its socket, so only a ping may claim reachability.
 *
 * Nothing here executes remotely or falls back to local execution: a node that
 * is unknown, offline, or silent is a failure, never a quiet local answer.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { NodeMeta } from './protocol.gen.js'
import { fail, isSigilError } from './errors.js'
import type { SigilLink } from './link.js'
import { parseNodeListPath, parseNodeStatusPath } from './res-path.js'
import type { NodeRegistry } from './registry.js'

/** Model-visible tool name. */
export const RES_TOOL_NAME = 'res'
/** Relative deadline for the `node.ping` that backs `status`. */
export const NODE_PING_DEADLINE_MS = 5000

/** Everything the tool reads from its owner. */
export interface ResToolDeps {
  /** Registry of admitted nodes. */
  readonly registry: NodeRegistry
  /** Live link for a node id, when one is attached. */
  readonly linkFor: (nodeId: string) => SigilLink | undefined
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
  }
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
      `status accepts res://node/<exact-name>/status, not ${JSON.stringify(path)}`,
    )
  }
  const meta = deps.registry.findByName(name)
  if (meta === undefined) fail('node_unknown', `no node is registered as ${name}`)
  if (meta.status !== 'online') fail('node_offline', `node ${name} is offline`)
  const link = deps.linkFor(meta.node_id)
  if (link === undefined) fail('node_offline', `node ${name} has no live link`)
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
 * Build the `res` tool definition.
 * @param deps - registry and live links.
 */
export function createResTool(deps: ResToolDeps): ToolDefinition {
  return defineTool({
    name: RES_TOOL_NAME,
    description:
      'Address remote nodes registered with this grimoire link. action "list" reads the in-memory registry and accepts res://node, res://node/<name-glob>, or one node\'s res://node/<name>/meta. action "status" accepts exactly one res://node/<name>/status, sends that node a real node.ping, and only reports metadata after the node answers. Nothing is executed on the local machine: an unknown, offline, or silent node is reported as a failure.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'status'],
        description:
          'list for registry metadata; status to ping one node and confirm it is reachable.',
      },
      path: {
        type: 'string',
        required: true,
        description:
          'res://node, res://node/<name-glob>, or res://node/<name>/meta for list; res://node/<exact-name>/status for status.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: (args) => args.action === 'list',
    async execute(args, exec) {
      if (args.action === 'list') return listNodes(deps, args.path)
      return statusNode(deps, args.path, exec.signal)
    },
  })
}
