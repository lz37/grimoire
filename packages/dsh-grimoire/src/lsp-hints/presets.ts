/**
 * The bundled LSP preset table as example knowledge, and the pure rules that turn
 * it into a suggestion for one workspace.
 *
 * OMP's `packages/coding-agent/src/lsp/defaults.json` is copied into
 * `./defaults.json` and inlined at build time. It is *only* a knowledge base for
 * the sentences Arcanist appends to a conversation: weaved never reads it, no
 * workspace configuration is merged with it, and nothing in this module starts a
 * server or writes a file. The table carries three kinds of metadata:
 *
 * * `alternativeGroup` — entries that are alternatives for one language. An Agent
 *   has to pick one, so they are shown with an explicit `OR` rather than as a
 *   combined plan; this module never decides between them.
 * * `suggest: false` — an entry that must not be offered as a generic stdio
 *   language server (`swiftlint` is driven by a dedicated client upstream).
 * * OMP's own runtime hints (`capabilities`, `isLinter`, `warmupTimeoutMs`) —
 *   kept in the data, never emitted in an example: weaved negotiates nothing on a
 *   server's behalf, so an example must not claim a capability.
 */
import { LSP_DEFAULTS } from '#dsh-grimoire/lsp-hints/defaults-content'

/** One bundled entry, as `defaults.json` spells it. */
export interface LspPreset {
  readonly command: string
  readonly args?: readonly string[]
  readonly fileTypes?: readonly string[]
  readonly rootMarkers?: readonly string[]
  readonly languageId?: string
  readonly initOptions?: unknown
  readonly settings?: unknown
  /** Arcanist-only: entries that are alternatives for the same language. */
  readonly alternativeGroup?: string
  /** Arcanist-only: never offer this entry in an example. */
  readonly suggest?: boolean
  /** OMP-only runtime hints; never emitted. */
  readonly capabilities?: unknown
  readonly isLinter?: boolean
  readonly warmupTimeoutMs?: number
}

/** The bundled table, keyed by entry name. */
export type LspPresetTable = Readonly<Record<string, LspPreset>>

/** One server entry as an example prints it, without any metadata. */
export interface ExampleEntry {
  readonly name: string
  readonly entry: Readonly<Record<string, unknown>>
}

/** Entries that may be offered together, or as alternatives when there are several. */
export interface ExampleGroup {
  /** Group identity: the shared `alternativeGroup`, or the entry name. */
  readonly key: string
  /** Members in name order; more than one means "choose exactly one". */
  readonly members: readonly ExampleEntry[]
}

/** One server a workspace file declares, as a hint has to reason about it. */
export interface ServerDeclaration {
  /** Suffixes the entry declares; empty means it never handles a file. */
  readonly fileTypes: readonly string[]
  /** `disabled: true` entries are declared but never run. */
  readonly disabled: boolean
}

/** Every declared server, by entry name, read from the workspace file itself. */
export type ServerDeclarations = ReadonlyMap<string, ServerDeclaration>

/** How many groups one hint may mention, so a polyglot root stays readable. */
export const MAX_EXAMPLE_GROUPS = 4

/**
 * Root markers that are not evidence on their own.
 *
 * A repository root says nothing about which language a workspace is, so `.git`
 * alone must not produce a hint. Only the marker is ignored, never the server: an
 * entry that also matches `Package.swift` or `Cargo.toml` is still suggested. A
 * write or edit is different — the file type is direct language evidence — so a
 * mutation hint counts every marker, blacklisted ones included.
 */
const BLACKLISTED_MARKERS: Readonly<Record<string, true>> = { '.git': true }

/**
 * One entry as an example may show it.
 *
 * A whitelist, not a subtraction: the generated block can only ever contain the
 * fields a workspace file accepts, so neither Arcanist's metadata nor OMP's
 * runtime hints can leak into a suggestion.
 * @param preset - the bundled entry.
 * @returns the server entry a `.lsp.json` example contains.
 */
export function exampleEntry(preset: LspPreset): Readonly<Record<string, unknown>> {
  return {
    command: preset.command,
    ...(preset.args === undefined ? {} : { args: [...preset.args] }),
    ...(preset.fileTypes === undefined ? {} : { fileTypes: [...preset.fileTypes] }),
    ...(preset.rootMarkers === undefined ? {} : { rootMarkers: [...preset.rootMarkers] }),
    ...(preset.languageId === undefined ? {} : { languageId: preset.languageId }),
    ...(preset.initOptions === undefined ? {} : { initOptions: preset.initOptions }),
    ...(preset.settings === undefined ? {} : { settings: preset.settings }),
  }
}

/** `*`-and-`?` matching over one entry name, as a shell glob means it. */
export function globMatches(pattern: string, name: string): boolean {
  const patternAt = Array.from(pattern)
  const nameAt = Array.from(name)
  let at = 0
  let next = 0
  let star: number | undefined
  let resume = 0
  while (next < nameAt.length) {
    const expected = patternAt[at]
    if (expected === '*') {
      star = at
      at += 1
      resume = next
    } else if (expected === '?') {
      at += 1
      next += 1
    } else if (expected !== undefined && expected === nameAt[next]) {
      at += 1
      next += 1
    } else if (star === undefined) {
      return false
    } else {
      at = star + 1
      resume += 1
      next = resume
    }
  }
  while (patternAt[at] === '*') at += 1
  return at === patternAt.length
}

/**
 * Whether any usable root marker exists in the entries a workspace root reported.
 *
 * The entries are root-relative paths with `/` separators. A marker without a
 * separator is matched against the root's own entry names only, exactly as weaved
 * filters applicability; a marker that names a nested path must be present as that
 * exact path. An entry with no markers applies anywhere.
 *
 * Markers in {@link BLACKLISTED_MARKERS} are ignored unless `includeBlacklisted`
 * says otherwise: `.git` is not language evidence, while a mutation's file type is.
 * @param markers - the entry's `rootMarkers`.
 * @param present - root-relative paths that exist.
 * @param includeBlacklisted - count every marker, as a mutation hint does.
 * @returns whether the entry applies to that root.
 */
export function markersPresent(
  markers: readonly string[],
  present: ReadonlySet<string>,
  includeBlacklisted = false,
): boolean {
  if (markers.length === 0) return true
  const evidence = includeBlacklisted
    ? markers
    : markers.filter((marker) => !Object.hasOwn(BLACKLISTED_MARKERS, marker))
  if (evidence.length === 0) return false
  const rootEntries = [...present].filter((entry) => !entry.includes('/'))
  return evidence.some((marker) =>
    marker.includes('/')
      ? present.has(marker)
      : rootEntries.some((entry) => globMatches(marker, entry)),
  )
}

/** Whether any declared suffix covers a file name, as weaved compares suffixes. */
export function handlesName(fileTypes: readonly string[], fileName: string): boolean {
  const name = fileName.toLowerCase()
  return fileTypes.some((suffix) => suffix.length > 0 && name.endsWith(suffix.toLowerCase()))
}

/** Whether an entry's `fileTypes` cover a file name, as weaved compares suffixes. */
export function handlesFile(preset: LspPreset, fileName: string): boolean {
  return handlesName(preset.fileTypes ?? [], fileName)
}

/** Whether two suffix lists can both handle one file name, as weaved compares suffixes. */
function sharesFileType(left: readonly string[], right: readonly string[]): boolean {
  const rightSuffixes = right.map((suffix) => suffix.toLowerCase())
  return left.some((suffix) => {
    const leftSuffix = suffix.toLowerCase()
    return rightSuffixes.some(
      (rightSuffix) => leftSuffix.endsWith(rightSuffix) || rightSuffix.endsWith(leftSuffix),
    )
  })
}

/** Whether any declaration already claims one of a group's file types. */
function declaredOverlaps(declared: ServerDeclarations, fileTypes: readonly string[]): boolean {
  for (const declaration of declared.values()) {
    if (sharesFileType(declaration.fileTypes, fileTypes)) return true
  }
  return false
}

/**
 * The groups one workspace should be shown an example for.
 *
 * Selection uses exactly two facts: the declarations in the workspace's current
 * configuration file, and the markers/file name observed right now. It never
 * infers coverage from the running service list and never probes a binary, but a
 * declaration *is* user intent: a declared custom server that claims `.rs` means
 * the Rust language is configured, so the bundled `rust-analyzer` is not nagged
 * about, and a `disabled` declaration counts the same way.
 *
 * * Open: a group is dropped when any member is declared, or when a declaration's
 *   file types intersect the group's file types.
 * * Mutation: a declaration whose file types cover the mutated file means that
 *   language is configured, so nothing is suggested for this trigger; otherwise a
 *   declared member is skipped and an undeclared alternative may still be offered.
 * @param input.table - the bundled table.
 * @param input.declared - servers the workspace file declares.
 * @param input.present - root-relative paths that exist below the workspace root.
 * @param input.fileName - the mutated file, when the hint follows a write or edit.
 * @param input.limit - maximum groups to return.
 * @returns groups in group-key order, each with members in name order.
 */
export function exampleGroups(input: {
  readonly table: LspPresetTable
  readonly declared?: ServerDeclarations
  readonly present: ReadonlySet<string>
  readonly fileName?: string
  readonly limit?: number
}): ExampleGroup[] {
  const { table, present, fileName, limit = MAX_EXAMPLE_GROUPS } = input
  const declared = input.declared ?? new Map<string, ServerDeclaration>()
  const mutation = fileName !== undefined
  if (
    mutation &&
    [...declared.values()].some((declaration) => handlesName(declaration.fileTypes, fileName))
  ) {
    return []
  }
  const byGroup = new Map<string, string[]>()
  for (const name of Object.keys(table).toSorted()) {
    const group = table[name]?.alternativeGroup ?? name
    const names = byGroup.get(group) ?? []
    names.push(name)
    byGroup.set(group, names)
  }
  const groups: ExampleGroup[] = []
  for (const key of [...byGroup.keys()].toSorted()) {
    const names = byGroup.get(key) ?? []
    if (!mutation) {
      if (names.some((name) => declared.has(name))) continue
      const groupTypes = names.flatMap((name) => table[name]?.fileTypes ?? [])
      if (declaredOverlaps(declared, groupTypes)) continue
    }
    const members = names.flatMap((name): ExampleEntry[] => {
      const preset = table[name]
      if (preset === undefined || preset.suggest === false) return []
      if (declared.has(name)) return []
      // A mutation's file type is direct language evidence, so every root marker
      // counts; an open hint has only the root, where `.git` alone proves nothing.
      if (!markersPresent(preset.rootMarkers ?? [], present, mutation)) return []
      if (fileName !== undefined && !handlesFile(preset, fileName)) return []
      return [{ name, entry: exampleEntry(preset) }]
    })
    if (members.length > 0) groups.push({ key, members })
  }
  return groups.slice(0, limit)
}

/**
 * The `{ "servers": { … } }` document a suggestion prints when no configuration
 * exists yet: the Agent can save it as the whole file.
 * @param members - entries to include, in the order they should print.
 * @returns pretty-printed JSON, ready to copy into a workspace file.
 */
export function serversDocument(members: readonly ExampleEntry[]): string {
  const servers: Record<string, unknown> = {}
  for (const member of members) servers[member.name] = member.entry
  return JSON.stringify({ servers }, null, 2)
}

/**
 * One `"name": { … }` fragment, for inserting into an existing `servers` object.
 *
 * No outer `servers` object and no braces of its own: printing a whole document
 * here would tell the Agent to replace the file it was told to append to.
 * @param member - the entry to print.
 * @returns the member as a JSON object member, indented so it reads on its own.
 */
export function entryFragment(member: ExampleEntry): string {
  const lines = JSON.stringify(member.entry, null, 2).split('\n')
  const body = lines.map((line, index) => (index === 0 ? line : `  ${line}`)).join('\n')
  return `${JSON.stringify(member.name)}: ${body}`
}

/**
 * The JSON block one hint prints.
 *
 * A file that does not exist is shown as a complete document; a file that does is
 * shown as the members to add, separated by commas, with no `servers` wrapper.
 * @param members - entries to include, in the order they should print.
 * @param appending - whether the workspace already has a configuration file.
 * @returns pretty-printed JSON.
 */
export function exampleText(members: readonly ExampleEntry[], appending: boolean): string {
  return appending
    ? members.map((member) => entryFragment(member)).join(',\n')
    : serversDocument(members)
}

/** The table as it ships, for callers that only have this module. */
export const TABLE: LspPresetTable = LSP_DEFAULTS
