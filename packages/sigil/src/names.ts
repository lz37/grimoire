import { NODE_NAME_REGEX } from '#sigil/protocol.gen'

/** The name alphabet shared by the registry, the wire handshake, and every resource segment. */
const NAME = new RegExp(NODE_NAME_REGEX)

/** Whether the value is a legal registry name. */
export function isNodeName(value: string): boolean {
  return NAME.test(value)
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
