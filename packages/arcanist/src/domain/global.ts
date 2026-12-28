/**
 * The global layer's virtual filesystem rules.
 *
 * The layer is addressable only through these paths: the rules file, one
 * command template per command, and a skill's manifest and attachments below
 * its directory. A host stores the files and decides its own keys and versions;
 * this module decides what a path means, which unit a removal covers, and the
 * limits a write or removal must respect.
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

/** Path prefix of one global command directory. */
export const GLOBAL_COMMANDS_PREFIX = 'commands/'

/** Suffix of one global command template file. */
export const GLOBAL_COMMAND_SUFFIX = '.md'

/** Longest body one global file may carry, as the contract states it. */
export const GLOBAL_BODY_MAX_BYTES = 64 * 1024

/** How many files one skill removal may cover. */
export const GLOBAL_REMOVE_MAX_KEYS = 32

/** Resource names: the shared resource alphabet, minus the two directory names. */
const RESOURCE_NAME = /^[a-z0-9._-]+$/u

function isResourceName(name: string): boolean {
  return RESOURCE_NAME.test(name) && name !== '.' && name !== '..'
}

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
  return isResourceName(name)
}

/**
 * Whether one command template name is legal.
 *
 * Commands share the resource alphabet and naming rules with skills; the
 * stored file adds the `.md` suffix, which is parsed off before this check.
 *
 * @param name - the candidate command name, without `.md`.
 * @returns whether it may name a command.
 */
export function isGlobalCommandName(name: string): boolean {
  return isResourceName(name)
}

/** The manifest path of one skill, or undefined when the name is invalid. */
export function globalSkillManifestPath(name: string): string | undefined {
  return isGlobalSkillName(name) ? `${GLOBAL_SKILLS_PREFIX}${name}/${GLOBAL_SKILL_FILE}` : undefined
}

/** The template path of one command, or undefined when the name is invalid. */
export function globalCommandPath(name: string): string | undefined {
  return isGlobalCommandName(name)
    ? `${GLOBAL_COMMANDS_PREFIX}${name}${GLOBAL_COMMAND_SUFFIX}`
    : undefined
}

/** One main definition entry: a skill manifest or one command template. */
export type GlobalDefinition =
  | {
      readonly kind: 'skill'
      readonly name: string
      readonly path: string
      readonly directory: string
    }
  | { readonly kind: 'command'; readonly name: string; readonly path: string }

/**
 * Classify one main definition path.
 *
 * Attachments under a skill are ordinary stored files but are not discovery
 * entries: only `skills/<name>/SKILL.md` and `commands/<name>.md` name a
 * definition. The function returns undefined for the rules file, attachments,
 * and illegal addresses.
 *
 * @param path - a path inside the global layer.
 * @returns the definition metadata, or undefined when it names no main entry.
 */
export function globalDefinitionPath(path: string): GlobalDefinition | undefined {
  if (path.startsWith(GLOBAL_COMMANDS_PREFIX)) {
    const command = globalFilePath(path)
    if (command === undefined) return undefined
    const rest = command.slice(GLOBAL_COMMANDS_PREFIX.length)
    if (!rest.endsWith(GLOBAL_COMMAND_SUFFIX)) return undefined
    const name = rest.slice(0, -GLOBAL_COMMAND_SUFFIX.length)
    if (!isGlobalCommandName(name)) return undefined
    return { kind: 'command', name, path: command }
  }
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX) || globalFilePath(path) === undefined) {
    return undefined
  }
  const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
  const segments = rest.split('/')
  if (segments.length !== 2 || segments[1] !== GLOBAL_SKILL_FILE) return undefined
  const name = segments[0]
  if (name === undefined || !isGlobalSkillName(name)) return undefined
  return {
    kind: 'skill',
    name,
    path,
    directory: `${GLOBAL_SKILLS_PREFIX}${name}`,
  }
}

function isSkillPath(path: string): boolean {
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return false
  const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
  const segments = rest.split('/')
  if (segments.length < 2) return false
  const name = segments[0]
  if (name === undefined || !isGlobalSkillName(name)) return false
  const tail = segments.slice(1)
  if (tail.length === 1 && tail[0] === GLOBAL_SKILL_FILE) return true
  return tail.every((segment) => isResourceName(segment))
}

/**
 * The virtual file path one address names.
 *
 * The whitelist is the rules file, one command template, and any file inside a
 * skill directory: the exact `SKILL.md` manifest and its attachments, references
 * and templates. Attachment segments must be legal resource names, so traversal,
 * absolute spellings, backslashes, NULs and invalid names are refused.
 *
 * @param path - a path inside the global layer, without a leading slash.
 * @returns the path when it names a stored file, or undefined otherwise.
 */
export function globalFilePath(path: string): string | undefined {
  if (path === GLOBAL_AGENTS_PATH) return path
  if (path.startsWith(GLOBAL_COMMANDS_PREFIX)) {
    const rest = path.slice(GLOBAL_COMMANDS_PREFIX.length)
    if (!rest.endsWith(GLOBAL_COMMAND_SUFFIX)) return undefined
    const name = rest.slice(0, -GLOBAL_COMMAND_SUFFIX.length)
    return isGlobalCommandName(name) ? path : undefined
  }
  return isSkillPath(path) ? path : undefined
}

/**
 * The canonical virtual directory one address names.
 *
 * `'.'` is the root, `'commands'` holds flat command files, `'skills'` holds
 * skill directories, and `'skills/<name>'` plus nested attachment directories
 * hold that skill's files. A path that can also spell a stored attachment file
 * is a potential directory prefix here; callers resolve an existing file first.
 * Trailing slashes are accepted and removed from the canonical result.
 *
 * @param path - a virtual path, with `'.'` or `'./'` naming the root.
 * @returns the canonical directory path, or undefined when the path names no directory.
 */
export function globalDirectoryPath(path: string): string | undefined {
  if (path === '.' || path === './') return '.'
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.includes('//')
  ) {
    return undefined
  }
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  if (trimmed.length === 0 || trimmed.endsWith('/')) return undefined
  const segments = trimmed.split('/')
  if (!segments.every((segment) => isResourceName(segment))) return undefined
  const first = segments[0]
  if (first === 'commands' || first === 'skills') {
    if (segments.length === 1) return first
    if (first === 'commands') return undefined
    if (segments.length >= 2 && segments[1] !== undefined && isGlobalSkillName(segments[1])) {
      return segments.join('/')
    }
  }
  return undefined
}

/** Whether one address names a virtual directory. */
export function isGlobalDirectoryPath(path: string): boolean {
  return globalDirectoryPath(path) !== undefined
}

/**
 * Resolve one relative resource reference from a selected Global directory.
 *
 * The base must be a skill directory (or a directory inside one); the reference
 * is interpreted relative to it and must name a file in that same skill. Absolute
 * POSIX/Windows spellings, backslashes, NULs, traversal, `.` segments, invalid
 * names and paths crossing to another skill are refused.
 *
 * @param baseDirectory - the selected directory inside `skills/<name>`.
 * @param reference - the relative file reference written in a definition.
 * @returns the canonical file path, or undefined when the reference is refused.
 */
export function globalResolveReference(
  baseDirectory: string,
  reference: string,
): string | undefined {
  const directory = globalDirectoryPath(baseDirectory)
  if (directory === undefined || !directory.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  if (
    reference.length === 0 ||
    reference.startsWith('/') ||
    reference.includes('\\') ||
    reference.includes('\0') ||
    /^[A-Za-z]:/u.test(reference)
  ) {
    return undefined
  }
  const normalized = reference.startsWith('./') ? reference.slice(2) : reference
  if (normalized.length === 0 || normalized.endsWith('/') || normalized.includes('//')) {
    return undefined
  }
  const segments = normalized.split('/')
  if (!segments.every((segment) => isResourceName(segment))) return undefined
  const directorySegments = directory.split('/')
  const skillName = directorySegments[1]
  if (skillName === undefined) return undefined
  const candidate = `${directory}/${normalized}`
  const file = globalFilePath(candidate)
  if (file === undefined) return undefined
  return file.startsWith(`${GLOBAL_SKILLS_PREFIX}${skillName}/`) ? file : undefined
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
 * `delete` names a unit, not a file: the rules file, a command or one skill
 * attachment is one file, and a skill directory is its whole contents — the
 * unit a human approved. A skill's `SKILL.md` address is not removable on its
 * own because the skill, not its discovery entry, is what disappears through
 * the protected group removal.
 *
 * @param path - a path inside the global layer.
 * @returns the target, or undefined when the path is not removable.
 */
export function globalRemovalTarget(path: string): GlobalRemovalTarget | undefined {
  if (path === GLOBAL_AGENTS_PATH) return { kind: 'file', path }
  if (path.startsWith(GLOBAL_SKILLS_PREFIX)) {
    const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
    if (isGlobalSkillName(rest)) {
      const prefix = `${GLOBAL_SKILLS_PREFIX}${rest}/`
      return { kind: 'skill', name: rest, prefix, manifest: `${prefix}${GLOBAL_SKILL_FILE}` }
    }
    const definition = globalDefinitionPath(path)
    if (definition?.kind === 'skill') return undefined
    if (globalFilePath(path) !== undefined) return { kind: 'file', path }
    return undefined
  }
  if (globalFilePath(path) !== undefined) return { kind: 'file', path }
  return undefined
}

/**
 * The primary file a removal must observe and remove.
 *
 * A file target removes itself; a skill target names its manifest as the
 * discovery entry, while a guarded group removal also observes every member.
 *
 * @param target - a removal unit decided by {@link globalRemovalTarget}.
 * @returns the virtual file path to remove.
 */
export function globalRemovalFile(target: GlobalRemovalTarget): string {
  return target.kind === 'file' ? target.path : target.manifest
}

/**
 * Whether one stored file belongs to a removal target.
 *
 * A skill covers every file below its directory prefix, including attachments
 * in nested directories; a file target covers only itself.
 *
 * @param target - a removal unit.
 * @param path - a stored file path.
 * @returns whether removing the target covers that path.
 */
export function globalRemovalCovers(target: GlobalRemovalTarget, path: string): boolean {
  return target.kind === 'file' ? path === target.path : path.startsWith(target.prefix)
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
