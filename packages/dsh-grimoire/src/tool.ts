/**
 * The one model-visible `res` tool for this slice.
 *
 * Both actions are registry operations with a deliberate difference: `list`
 * answers from memory only, while `status` proves the node is alive by driving a
 * real `node.ping` request/response before it reports metadata. That difference
 * is the whole point of the slice — a registry entry can outlive its socket, so
 * only a ping may claim a node is reachable.
 *
 * Nothing here executes remotely or falls back to local execution: a node that
 * is unknown, offline, or silent is a failure, never a quiet local answer.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ErrorCode, NodeMeta } from './protocol.gen.js'
import { isSigilError } from './errors.js'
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
  /** Clock for `last_seen` refreshes. */
  readonly now: () => Date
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

/** One tool failure, coded with the wire identifier for the same condition. */
function fail(code: ErrorCode, message: string): never {
  throw new HarnessError(message, code)
}

/** Registry-only listing. */
function listNodes(deps: ResToolDeps, path: string): JsonValue {
  const selector = parseNodeListPath(path)
  if (selector === undefined) {
    fail(
      'path_invalid',
      `list accepts res://node or res://node/<name-glob>, not ${JSON.stringify(path)}`,
    )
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
    fail('path_invalid', `status accepts res://node/<exact-name>, not ${JSON.stringify(path)}`)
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
  deps.registry.touch(meta.node_id, deps.now())
  const current = deps.registry.get(meta.node_id) ?? meta
  return { action: 'status', path, node: jsonNode(current) }
}

/**
 * Build the `res` tool definition.
 * @param deps - registry, live links, and clock.
 */
export function createResTool(deps: ResToolDeps): ToolDefinition {
  return defineTool({
    name: RES_TOOL_NAME,
    description:
      'Address remote nodes registered with this grimoire link. action "list" reads the in-memory registry and accepts res://node or res://node/<name-glob>. action "status" accepts one exact res://node/<name>, sends that node a real node.ping, and only reports metadata after the node answers. Nothing is executed on the local machine: an unknown, offline, or silent node is reported as a failure.',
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
          'res://node or res://node/<name-glob> for list; res://node/<exact-name> for status.',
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
