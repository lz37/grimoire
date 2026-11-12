import { TABLE } from '#dsh-grimoire/lsp-hints/presets'

import type { LspConfigMode } from 'arcanist'

import type { ServerDeclaration, ServerDeclarations } from '#dsh-grimoire/lsp-hints/presets'

/** The only configuration file a workspace can declare language servers in. */
export const CONFIG_FILE = '.lsp.json'

/** The workspace configuration as an advisory sees it. */
export interface ConfigState {
  readonly mode: LspConfigMode
  readonly declarations: ServerDeclarations
}

/** The declarations and mode one parsed configuration carries. */
export interface ParsedConfig {
  readonly mode: Exclude<LspConfigMode, 'create-file'>
  readonly declarations: ServerDeclarations
}

/**
 * The markers one detection asks about, split by how the node can see them.
 *
 * The node's `search.glob` walk skips hidden entries and ignore rules, so a marker
 * such as `.eslintrc` is invisible to it, while `fs.stat` sees exactly one path,
 * hidden or not. Visible markers are therefore one glob request and the hidden
 * names are one stat each. Both are best effort: a marker that cannot be observed
 * only suppresses a suggestion, and a suggestion is never made for an entry whose
 * marker was not seen.
 */
interface MarkerSet {
  /** Brace alternation of the visible markers, for one `search.glob`. */
  readonly pattern: string
  /** Hidden entries, each a separate `fs.stat`. */
  readonly hidden: readonly string[]
}

function markerSet(): MarkerSet {
  const visible = new Set<string>()
  const hidden = new Set<string>()
  for (const preset of Object.values(TABLE)) {
    for (const marker of preset.rootMarkers ?? []) {
      const hiddenName = marker.startsWith('.') && !marker.includes('*') && !marker.includes('?')
      if (hiddenName) hidden.add(marker)
      else visible.add(marker)
    }
  }
  return { pattern: `{${[...visible].toSorted().join(',')}}`, hidden: [...hidden].toSorted() }
}

/** The marker plan, computed once per process. */
export const MARKERS = markerSet()

/** No declarations yet: the empty map an advisory adds servers to. */
export function emptyDeclarations(): ServerDeclarations {
  return new Map<string, ServerDeclaration>()
}

/** Whether a value is an array of non-empty strings; the array itself may be empty. */
function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
}

/** Whether a value is a plain object, for an `initOptions`/`settings` field. */
function isObjectValue(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a root marker stays inside the workspace root.
 *
 * Mirrors the node's rule conservatively across platforms: an absolute path, a
 * drive prefix, a UNC prefix or a `..` segment is refused, and a marker the two
 * sides could interpret differently simply yields no hint.
 */
function markerInsideRoot(marker: string): boolean {
  if (marker.length === 0 || marker.includes('\u0000')) return false
  if (marker.startsWith('/') || marker.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(marker)) return false
  return !marker.split(/[\\/]/).some((part) => part === '..')
}

/** One declared entry, validated against the exact shape the node accepts. */
function declarationOf(entry: object): ServerDeclaration | undefined {
  if ('command' in entry && (typeof entry.command !== 'string' || entry.command.length === 0)) {
    return undefined
  }
  if ('languageId' in entry) {
    if (typeof entry.languageId !== 'string' || entry.languageId.length === 0) return undefined
  }
  let disabled = false
  if ('disabled' in entry) {
    if (typeof entry.disabled !== 'boolean') return undefined
    disabled = entry.disabled
  }
  let fileTypes: string[] = []
  if ('fileTypes' in entry) {
    if (!isStringList(entry.fileTypes)) return undefined
    fileTypes = entry.fileTypes
  }
  if ('args' in entry && !isStringList(entry.args)) return undefined
  let rootMarkers: string[] = []
  if ('rootMarkers' in entry) {
    if (!isStringList(entry.rootMarkers)) return undefined
    rootMarkers = entry.rootMarkers
  }
  if (!rootMarkers.every(markerInsideRoot)) return undefined
  if ('initOptions' in entry && !isObjectValue(entry.initOptions)) return undefined
  if ('settings' in entry && !isObjectValue(entry.settings)) return undefined
  return { fileTypes, disabled }
}

/**
 * Parse one configuration into declarations and the message mode.
 *
 * A file the node would reject is not used at all: an unparseable object, a
 * `servers` value that is not an object, or any entry whose known fields have the
 * wrong shape abandons the hint. Unknown fields are ignored, as the node ignores
 * them. Every declared name counts, including `disabled` entries and entries
 * whose root markers filter them out, because suggesting one again would only
 * repeat what the file already says.
 * @param text - the exact file text.
 * @returns the declarations, or `undefined` when the file is not usable.
 */
export function parseWorkspaceConfig(text: string): ParsedConfig | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  if (!('servers' in value)) {
    return { mode: 'add-servers', declarations: emptyDeclarations() }
  }
  const servers = value.servers
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) return undefined
  const declarations = new Map<string, ServerDeclaration>()
  for (const [name, entry] of Object.entries(servers)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const declaration = declarationOf(entry)
    if (declaration === undefined) return undefined
    declarations.set(name, declaration)
  }
  return { mode: 'append-entries', declarations }
}
