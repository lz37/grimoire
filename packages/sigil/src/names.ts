import { NODE_NAME_REGEX } from '#sigil/protocol.gen'

/** The name alphabet shared by the registry, the wire handshake, and every resource segment. */
const NAME = new RegExp(NODE_NAME_REGEX)

/** The wire accepts self-reported names independently of the trusted alias. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
}

/** Only an addressable alias can become a registry target. */
export function isNodeAlias(value: string): boolean {
  return value !== 'global' && value !== '.' && value !== '..' && isNodeName(value)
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
