/**
 * The local built-ins a grimoire Agent must not keep alongside the remote
 * surface. The set is intentionally a denylist: a standard preset is untouched,
 * and a new dsh built-in is not silently hidden until it is named here.
 */

export { MASKED_TOOL_NAMES } from '#dsh-grimoire/tools/policy'
