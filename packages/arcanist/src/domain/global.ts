/**
 * The global layer's virtual filesystem rules.
 *
 * The layer is addressable only through these paths: the rules file and one
 * skill manifest per skill directory. A host stores the files and decides its
 * own keys and versions; this module decides what a path means, which unit a
 * removal covers, and the limits a write or removal must respect.
 */

/**
 * The human label stored error payloads use for the global layer.
 *
 * The model addresses this layer by field (`global {file}`), so this string is
 * never parsed, routed, or shown as an address; it only names the layer in
 * diagnostics.
 */
export const GLOBAL_ROOT = 'grimoire:global'

/** Path of the global rules file. */
export const GLOBAL_AGENTS_PATH = 'AGENTS.md'

/** Path prefix of one global skill directory. */
export const GLOBAL_SKILLS_PREFIX = 'skills/'

/** File name one skill directory must carry. */
export const GLOBAL_SKILL_FILE = 'SKILL.md'

/** Longest body one global file may carry, as the contract states it. */
export const GLOBAL_BODY_MAX_BYTES = 64 * 1024

/** How many files one skill removal may cover. */
export const GLOBAL_REMOVE_MAX_KEYS = 32

/** Skill names: the shared resource alphabet, minus the two directory names. */
const SKILL_NAME = /^[a-z0-9._-]+$/u

/**
 * Whether one skill directory name is legal.
 *
 * Same alphabet as every other resource name, and `.`/`..` are excluded by name
 * because they are directory traversal spellings rather than skill names — the
 * key is flat, but an address that reads like traversal is still not one.
 *
 * @param name - the candidate directory name.
 * @returns whether it may name a skill.
 */
export function isGlobalSkillName(name: string): boolean {
  return SKILL_NAME.test(name) && name !== '.' && name !== '..'
}

/**
 * The virtual file path one address names.
 *
 * The whitelist is exactly two shapes: the rules file, and one skill's
 * `SKILL.md`. Anything else — an unknown file, a deeper path, a skill directory
 * whose name is outside the alphabet, a bare `skills/<name>` — names nothing
 * this layer stores.
 *
 * @param path - a path inside the global layer, without a leading slash.
 * @returns the path when it names a stored file, or undefined otherwise.
 */
export function globalFilePath(path: string): string | undefined {
  if (path === GLOBAL_AGENTS_PATH) return path
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
  if (!rest.endsWith(`/${GLOBAL_SKILL_FILE}`)) return undefined
  const name = rest.slice(0, -(GLOBAL_SKILL_FILE.length + 1))
  return isGlobalSkillName(name) ? path : undefined
}

/** What one removal address names: exactly one file, or a whole skill. */
export type GlobalRemovalTarget =
  | { readonly kind: 'file'; readonly path: string }
  | {
      readonly kind: 'skill'
      readonly name: string
      readonly prefix: string
      readonly manifest: string
    }

/**
 * What one removal of a global address covers.
 *
 * `delete` names a unit, not a file: the rules file is one file, and a skill is
 * its whole directory — the unit a human approved. A `SKILL.md` address is not a
 * removal target because the skill, not its manifest, is what disappears.
 *
 * @param path - a path inside the global layer.
 * @returns the target, or undefined when the path is not removable.
 */
export function globalRemovalTarget(path: string): GlobalRemovalTarget | undefined {
  if (path === GLOBAL_AGENTS_PATH) return { kind: 'file', path }
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const name = path.slice(GLOBAL_SKILLS_PREFIX.length)
  if (!isGlobalSkillName(name)) return undefined
  const prefix = `${GLOBAL_SKILLS_PREFIX}${name}/`
  return { kind: 'skill', name, prefix, manifest: `${prefix}${GLOBAL_SKILL_FILE}` }
}

/**
 * The one file a removal must observe and remove.
 *
 * A file target removes itself; a skill target is guarded by its manifest, the
 * only file path its directory can be written through.
 *
 * @param target - a removal unit decided by {@link globalRemovalTarget}.
 * @returns the virtual file path to remove.
 */
export function globalRemovalFile(target: GlobalRemovalTarget): string {
  return target.kind === 'file' ? target.path : target.manifest
}

/** How far one body overshoots the write cap: the data a body refusal is made of. */
export interface GlobalBodyOversize {
  /** Path inside the global layer, for the refusal message. */
  readonly path: string
  /** UTF-8 byte length the body would occupy. */
  readonly bytes: number
}

/**
 * Measure a body against the write cap.
 *
 * The cap is a write-side constraint: a reader never refuses state that is
 * already stored, because a deployment that once stored more must still be
 * readable.
 *
 * @param path - the global path being written, for the refusal message.
 * @param body - the exact text a write would send.
 * @returns the size a refusal reports, or undefined when the body fits.
 */
export function globalBodyRefusal(path: string, body: string): GlobalBodyOversize | undefined {
  const bytes = Buffer.byteLength(body, 'utf8')
  return bytes <= GLOBAL_BODY_MAX_BYTES ? undefined : { path, bytes }
}
