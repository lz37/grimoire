/**
 * The name alphabet shared by the registry, the wire handshake, and every
 * resource segment.
 *
 * This module deliberately contains no virtual-address grammar: the field-based tool
 * surface addresses nodes, workspaces, and servers as separate strings, so the
 * only thing those layers still need from the retired address syntax is the
 * character rule a name must satisfy.
 */
import { NODE_NAME_REGEX } from '#sigil/protocol.gen'

const NAME = new RegExp(NODE_NAME_REGEX)

/** A name glob adds only `*` and `?` to the legal name alphabet. */
const GLOB = /^[a-z0-9._*?-]+$/

/** Whether the value is a legal registry name. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
}

/** Whether the value is a legal name glob. */
export function isNameGlob(value: string): boolean {
  return GLOB.test(value) && value !== '.' && value !== '..'
}

/** Whether the value is a legal workspace name. */
export function isWorkspaceName(value: string): boolean {
  return NAME.test(value) && value !== '.' && value !== '..'
}

/** Whether the value is a legal MCP server name. */
export function isMcpServerName(value: string): boolean {
  return NAME.test(value) && value !== '.' && value !== '..'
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
