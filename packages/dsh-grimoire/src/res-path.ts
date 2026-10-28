/**
 * Canonical `res://node` resources and node-name globbing.
 *
 * A node exposes exactly two resources, and the path says which one is meant:
 * `res://node/<name>/meta` is registry metadata, `res://node/<name>/status` is
 * liveness proven by a real `node.ping`. Bare `res://node` and
 * `res://node/<name-glob>` remain valid `list` selectors, so a bare name segment
 * is always a glob and never an implicit alias for either resource — a path
 * whose meaning depends on which action received it is how tools rot.
 *
 * Node names come from one authority (`NODE_NAME_REGEX`, generated from the
 * protocol crate) so the registry, the wire handshake, and these paths can never
 * disagree about what a legal name is.
 */
import { NODE_NAME_REGEX } from './protocol.gen.js'

/** Root of the registry-only node namespace. */
export const RES_NODE_ROOT = 'res://node'

/** Trailing segment selecting one node's registry metadata. */
export const NODE_META_SUFFIX = 'meta'

/** Trailing segment selecting one node's liveness resource. */
export const NODE_STATUS_SUFFIX = 'status'

const NAME = new RegExp(NODE_NAME_REGEX)
const PREFIX = `${RES_NODE_ROOT}/`
/** Name globs add only `*` and `?` to the legal name alphabet. */
const GLOB = /^[a-z0-9._*?-]+$/

/** What a `list` path selects. */
export type NodeListSelector =
  | { readonly kind: 'all' }
  | { readonly kind: 'glob'; readonly glob: string }
  | { readonly kind: 'meta'; readonly name: string }

/** Whether the value is a legal registry name. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
}

/**
 * Split a path under the registry root into non-empty, non-traversal segments.
 * @param path - candidate path.
 * @returns the segments, or undefined when the path is outside the root.
 */
function nodeSegments(path: string): string[] | undefined {
  if (!path.startsWith(PREFIX)) return undefined
  const segments = path.slice(PREFIX.length).split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return undefined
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
  const segments = nodeSegments(path)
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
  const segments = nodeSegments(path)
  if (segments === undefined || segments.length !== 2) return undefined
  const [name, suffix] = segments
  if (suffix !== NODE_STATUS_SUFFIX || !isNodeName(name)) return undefined
  return name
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
