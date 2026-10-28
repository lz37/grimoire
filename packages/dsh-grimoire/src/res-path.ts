/**
 * `res://node` path selectors and node-name globbing.
 *
 * The path grammar of this slice is deliberately tiny — the two accepted forms
 * are `res://node` and `res://node/<segment>` — so every path this module
 * rejects is a bug in the caller, never a capability the tool silently drops.
 * Node names come from one authority (`NODE_NAME_REGEX`, generated from the
 * protocol crate) so the registry and the wire handshake can never disagree
 * about what a legal name is.
 */
import { NODE_NAME_REGEX } from './protocol.gen.js'

/** Root of the registry-only node namespace. */
export const RES_NODE_ROOT = 'res://node'

const NAME = new RegExp(NODE_NAME_REGEX)
const PREFIX = `${RES_NODE_ROOT}/`
/** Name globs add only `*` and `?` to the legal name alphabet. */
const GLOB = /^[a-z0-9._*?-]+$/

/** What a `list` path selects. */
export type NodeListSelector =
  | { readonly kind: 'all' }
  | { readonly kind: 'glob'; readonly glob: string }

/** Whether the value is a legal registry name. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
}

/** Single path segment under `res://node`, when the path has exactly one. */
function nodeSegment(path: string): string | undefined {
  if (!path.startsWith(PREFIX)) return undefined
  const segment = path.slice(PREFIX.length)
  if (segment.length === 0 || segment.includes('/')) return undefined
  // `.` and `..` are traversal markers, never registry names.
  if (segment === '.' || segment === '..') return undefined
  return segment
}

/**
 * Parse a `list` path.
 * @param path - `res://node` or `res://node/<name-glob>`.
 * @returns the selector, or undefined for any other path.
 */
export function parseNodeListPath(path: string): NodeListSelector | undefined {
  if (path === RES_NODE_ROOT) return { kind: 'all' }
  const segment = nodeSegment(path)
  if (segment === undefined || !GLOB.test(segment)) return undefined
  return { kind: 'glob', glob: segment }
}

/**
 * Parse a `status` path, which names exactly one node.
 * @param path - `res://node/<exact-name>`.
 * @returns the name, or undefined for any other path (wildcards included).
 */
export function parseNodeStatusPath(path: string): string | undefined {
  const segment = nodeSegment(path)
  if (segment === undefined || !isNodeName(segment)) return undefined
  return segment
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
