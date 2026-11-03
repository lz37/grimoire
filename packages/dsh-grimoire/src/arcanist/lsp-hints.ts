/**
 * Arcanist's LSP configuration hints.
 *
 * A workspace starts with no language servers: weaved reads only the workspace's
 * own `.lsp.json`, and nothing is merged in from anywhere else. A visible
 * `lsp.json` is not read at all, so a workspace that has only one is treated
 * exactly like a workspace with no configuration file. That is correct but easy
 * to miss, so after a successful `res open` and after a
 * successful `write`/`edit` Arcanist checks — through the node's existing
 * `workspace.status`, `search.glob`, `fs.stat` and `fs.read` methods — which
 * bundled example presets match the root and which the workspace already declares,
 * and appends one short message naming what could be added.
 *
 * Every path it reads is read inside the scope of the call that triggered it: the
 * `res open` or `write`/`edit` already resolved the agent's grant roots, and those
 * roots travel on the hook event to each `search.glob`, `fs.stat` and `fs.read`.
 * `workspace.status` is addressed by name and needs none. A trigger without a
 * roots snapshot is abandoned, because an unrestricted probe is never a hint.
 *
 * Selection is driven by exactly two facts: the declarations in the workspace's
 * current configuration file, and the markers/file name observed for this hint.
 * A declaration is user intent — `disabled` included — so a declared `my-rs` that
 * claims `.rs` means the Rust language is configured and the bundled
 * `rust-analyzer` is not suggested. Nothing here consults running services or
 * probes a binary.
 *
 * The message is advice only. It is labelled `LSP CONFIG EXAMPLE — NOT APPLIED`,
 * it says the programs are examples that may differ per node, and nothing here
 * ever writes a file or starts a server. Hints never add a wire method.
 *
 * Three shapes follow from what the workspace file says:
 *
 * * no file → a complete `{"servers": {…}}` document to create;
 * * a file without `servers` → the `servers` object to add, keeping its other
 *   top-level fields;
 * * a file with `servers` → only the missing `"name": {…}` members to insert.
 *
 * Delivery is per agent × node identity × workspace × group (`alternativeGroup` or
 * the server name), shared by `open` and `write`/`edit`: an unchanged
 * configuration, an unadopted example, or a `close` + re-open does not clear it.
 * Forgetting the agent or node identity clears it; an agent's `compaction/end`
 * clears only that agent's delivered groups. A probe first reads the candidates,
 * then atomically claims the groups that are neither delivered nor pending; a
 * successful append marks all of them, while a failed append, an unreadable or
 * invalid configuration, and a probe
 * invalidated by close/re-open, agent disposal or a forgotten node release the
 * claim and consume nothing. Scope and agent tokens make a stale probe unable to
 * deliver, mark, or erase a newer claim.
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { RemoteLink } from '#src/tools/remote'
import {
  exampleGroups,
  exampleText,
  MAX_EXAMPLE_GROUPS,
  TABLE,
  type ExampleGroup,
  type ServerDeclaration,
  type ServerDeclarations,
} from '#src/arcanist/presets'
import {
  describeError,
  isSigilError,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
  formatWorkspacePath,
} from 'sigil'
import type {
  MutationSucceededEvent,
  RemoteToolHooks,
  WorkspaceOpenedEvent,
} from '#src/tools/hooks'

/** The label every hint starts with; the model must never mistake it for a change. */
export const LSP_HINT_LABEL = 'LSP CONFIG EXAMPLE — NOT APPLIED'

/** Relative budget for each detection request. */
export const LSP_HINT_DEADLINE_MS = 10_000

/** Upper bound on marker entries one detection glob may return. */
export const LSP_HINT_MAX_MATCHES = 200

/** How many hidden-marker stats may be in flight at once. */
const STAT_CONCURRENCY = 8

/** The only configuration file a workspace can declare language servers in. */
const CONFIG_FILE = '.lsp.json'

/** A configuration file larger than this is not read for a hint. */
const CONFIG_MAX_BYTES = 256 * 1024

/** A configuration file with more lines than this is not read for a hint. */
const CONFIG_MAX_LINES = 256

/** What a hint is triggered by; only the message wording distinguishes them. */
type HintTrigger = 'open' | 'mutation'

/** How the workspace configuration shapes the message. */
export type ConfigMode = 'create-file' | 'add-servers' | 'append-entries'

/** Append one message to one agent; `false` means it did not reach a conversation. */
export type LspHintAppend = (agentId: string, text: string) => boolean

/** One live node/workspace scope; identity comparison invalidates stale probes. */
interface HintScope {
  /** An explicit `res open` keeps the scope alive until `closed`. */
  readonly open: boolean
  /** Number of probes still using this scope, including mutation-only scopes. */
  probes: number
}

/** One group already appended to one agent; kept until the agent or node is forgotten. */
interface DeliveredRecord {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  readonly group: string
}

/** One probe's claim over the groups it is about to append; its identity is the token. */
interface PendingRecord {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  readonly groups: readonly ExampleGroup[]
}

/** The entries that exist below one root, plus the root the node canonicalized. */
interface PresentEntries {
  readonly root: string
  readonly entries: ReadonlySet<string>
}

/** The workspace configuration as a hint sees it. */
interface ConfigState {
  readonly mode: ConfigMode
  readonly declarations: ServerDeclarations
}

/** One configuration read: usable or abandoned. */
type ConfigProbe =
  | { readonly kind: 'config'; readonly config: ConfigState }
  | { readonly kind: 'abandoned' }

/** One trigger, already resolved to a node, workspace, scope and agent token. */
interface DeliverInput {
  readonly agentId: string
  readonly node: string
  readonly nodeId: string
  readonly link: RemoteLink
  readonly workspace: string
  /** Live scope object: replaced by `open`, removed by `close` and `forgetNode`. */
  readonly scope: HintScope
  /** Agent token: removed by `forgetAgent`. */
  readonly agentToken: symbol
  /** Known for `open`; a mutation asks `workspace.status` for it. */
  readonly root?: string
  /**
   * Grant roots the triggering call was authorized against.
   *
   * Every path-targeted detection request carries them, so the node confines the
   * probe to the same scope as the call that caused it. An empty snapshot is not
   * a snapshot: the probe is abandoned rather than sent unrestricted.
   */
  readonly grantRoots: readonly string[]
  readonly fileName?: string
  readonly mode: HintTrigger
}

/** The group key one message section is deduplicated by. */
function groupKey(agentId: string, nodeId: string, workspace: string, group: string): string {
  return JSON.stringify([agentId, nodeId, workspace, group])
}

/**
 * Arcanist's per-process hint state: live node/workspace scopes, groups already
 * delivered, and the probes currently claiming them.
 *
 * Delivery is scoped to `agent × node × workspace × (alternativeGroup ??
 * serverName)`: an unchanged configuration, a later edit, a failed append
 * elsewhere, or a `close`/`re-open` does not reopen a delivered group. Forgetting
 * the agent or node identity clears that history; `compaction/end` clears only
 * the compacted agent's delivered groups so a later trigger can deliver again.
 */
export class LspConfigHints implements RemoteToolHooks {
  readonly #enabled: boolean
  readonly #append: LspHintAppend
  readonly #log: Logger
  /** Open scopes, plus mutation-only scopes only while their probes are alive. */
  readonly #scopes = new Map<string, Map<string, HintScope>>()
  /** Agent token per live agent; removed by `forgetAgent`. */
  readonly #agents = new Map<string, symbol>()
  /** Groups already appended, keyed by agent/node/workspace/group. */
  readonly #delivered = new Map<string, DeliveredRecord>()
  /** Groups a probe is currently about to append, same key space. */
  readonly #pending = new Map<string, PendingRecord>()

  constructor(options: {
    /** `lsp.configHints`; when false, no detection request is made at all. */
    readonly enabled: boolean
    readonly append: LspHintAppend
    readonly log: Logger
  }) {
    this.#enabled = options.enabled
    this.#append = options.append
    this.#log = options.log
  }

  workspaceOpened(event: WorkspaceOpenedEvent): void {
    if (!this.#enabled) return
    const scope = this.#replaceScope(event.nodeId, event.workspace)
    // A new open invalidates probes from the previous scope, but never the
    // delivery history: a group already appended stays delivered.
    this.#cancel((record) => record.nodeId === event.nodeId && record.workspace === event.workspace)
    scope.probes += 1
    void this.#deliver({
      agentId: event.agentId,
      node: event.node,
      nodeId: event.nodeId,
      link: event.link,
      workspace: event.workspace,
      root: event.root,
      scope,
      agentToken: this.#agentToken(event.agentId),
      mode: 'open',
      grantRoots: event.grantRoots,
    })
  }

  /**
   * One file mutation succeeded on a node-associated workspace.
   *
   * The file is named by the last segment of the path the node reported: that is
   * what the example table's file types are matched against, and the node's own
   * canonical spelling is the only one worth reading.
   */
  mutationSucceeded(event: MutationSucceededEvent): void {
    if (!this.#enabled) return
    const scope = this.#scope(event.nodeId, event.workspace)
    scope.probes += 1
    void this.#deliver({
      agentId: event.agentId,
      node: event.node,
      nodeId: event.nodeId,
      link: event.link,
      workspace: event.workspace,
      fileName: fileNameOf(event.resultPath),
      scope,
      agentToken: this.#agentToken(event.agentId),
      mode: 'mutation',
      grantRoots: event.grantRoots,
    })
  }

  /**
   * End one open scope.
   *
   * Removing the scope invalidates every probe that captured it; delivered groups
   * are untouched, so a `close` + `re-open` never repeats an example that was
   * already appended. Closing twice leaves the same state as never opening.
   */
  workspaceClosed(nodeId: string, workspace: string): void {
    const byWorkspace = this.#scopes.get(nodeId)
    byWorkspace?.delete(workspace)
    if (byWorkspace?.size === 0) this.#scopes.delete(nodeId)
    this.#cancel((record) => record.nodeId === nodeId && record.workspace === workspace)
  }

  /**
   * Forget what this agent was told before compaction removed those messages.
   * Live scopes, the agent token and pending probes stay intact; an append that
   * lands after compaction may therefore be hinted once more, which is cheaper
   * than losing the reminder forever.
   */
  compacted(agentId: string): void {
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every delivered group and pending probe one agent owns, and remove its
   * token so an in-flight probe for the previous agent cannot deliver into a later
   * agent that reuses the same id.
   */
  forgetAgent(agentId: string): void {
    this.#agents.delete(agentId)
    this.#cancel((record) => record.agentId === agentId)
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every live scope, delivered group and pending probe one node identity
   * owns. Called on identity replacement: the previous `node_id` no longer names
   * the machine behind the alias, so nothing filed under it may answer again.
   */
  forgetNode(nodeId: string): void {
    this.#scopes.delete(nodeId)
    this.#cancel((record) => record.nodeId === nodeId)
    this.#forgetDelivered((record) => record.nodeId === nodeId)
  }

  /** The current scope, or a mutation-only one reclaimed after its last probe. */
  #scope(nodeId: string, workspace: string): HintScope {
    let byWorkspace = this.#scopes.get(nodeId)
    if (byWorkspace === undefined) {
      byWorkspace = new Map()
      this.#scopes.set(nodeId, byWorkspace)
    }
    let scope = byWorkspace.get(workspace)
    if (scope === undefined) {
      scope = { open: false, probes: 0 }
      byWorkspace.set(workspace, scope)
    }
    return scope
  }

  /** Replace one open scope, invalidating every probe that captured the old one. */
  #replaceScope(nodeId: string, workspace: string): HintScope {
    let byWorkspace = this.#scopes.get(nodeId)
    if (byWorkspace === undefined) {
      byWorkspace = new Map()
      this.#scopes.set(nodeId, byWorkspace)
    }
    const scope: HintScope = { open: true, probes: 0 }
    byWorkspace.set(workspace, scope)
    return scope
  }

  /** The agent's current token, created on first use. */
  #agentToken(agentId: string): symbol {
    let token = this.#agents.get(agentId)
    if (token === undefined) {
      token = Symbol('agent')
      this.#agents.set(agentId, token)
    }
    return token
  }

  /** Whether a trigger's scope and agent tokens are both still current. */
  #current(input: DeliverInput): boolean {
    return (
      this.#scopes.get(input.nodeId)?.get(input.workspace) === input.scope &&
      this.#agents.get(input.agentId) === input.agentToken
    )
  }

  /** Reclaim a mutation-only scope after its last probe; open scopes stay live. */
  #finishScope(input: DeliverInput): void {
    input.scope.probes -= 1
    if (input.scope.open || input.scope.probes > 0) return
    const byWorkspace = this.#scopes.get(input.nodeId)
    if (byWorkspace?.get(input.workspace) !== input.scope) return
    byWorkspace.delete(input.workspace)
    if (byWorkspace.size === 0) this.#scopes.delete(input.nodeId)
  }

  /** Drop every pending claim a predicate selects. */
  #cancel(predicate: (record: PendingRecord) => boolean): void {
    for (const [key, record] of this.#pending) {
      if (predicate(record)) this.#pending.delete(key)
    }
  }

  /** Drop every delivered record a predicate selects. */
  #forgetDelivered(predicate: (record: DeliveredRecord) => boolean): void {
    for (const [key, record] of this.#delivered) {
      if (predicate(record)) this.#delivered.delete(key)
    }
  }

  /**
   * Probe one trigger, claim the groups still free, and append once.
   *
   * The candidate groups come first; only then are the ones neither delivered nor
   * already pending claimed. A stale probe (closed, re-opened or forgotten node)
   * returns before claiming, so it can neither deliver nor mark anything. A failed
   * or empty append releases exactly its own pending keys and consumes nothing.
   */
  async #deliver(input: DeliverInput): Promise<void> {
    let record: PendingRecord | undefined
    try {
      // Without a roots snapshot the trigger did not prove a scope, and a request
      // sent without grant roots is unrestricted on the node: abandon instead.
      if (input.grantRoots.length === 0) return
      const root = input.root ?? (await workspaceRoot(input.link, input.agentId, input.workspace))
      if (root === undefined) return
      const [present, probe] = await Promise.all([
        presentEntries(input.link, input.agentId, root, input.grantRoots),
        readConfig(input.link, input.agentId, root, input.grantRoots),
      ])
      if (present === undefined || probe.kind === 'abandoned') return
      if (!this.#current(input)) return
      const groups = exampleGroups({
        table: TABLE,
        declared: probe.config.declarations,
        present: present.entries,
        // The render cap applies after delivered/pending groups are removed; a
        // capped list here would leave groups beyond it permanently unreachable.
        limit: Number.MAX_SAFE_INTEGER,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
      })
      if (groups.length === 0) return
      record = this.#claim(groups, input)
      if (record === undefined) return
      const text = renderHint({
        node: input.node,
        workspace: input.workspace,
        config: probe.config,
        groups: record.groups,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        mode: input.mode,
      })
      if (text !== undefined && this.#append(input.agentId, text)) {
        this.#commit(record)
        record = undefined
        return
      }
    } catch (error) {
      this.#log.warn(`arcanist: LSP configuration hint failed: ${describeError(error)}`)
    } finally {
      if (record !== undefined) this.#release(record)
      this.#finishScope(input)
    }
  }

  /** Atomically claim the candidate groups that are neither delivered nor pending. */
  #claim(groups: readonly ExampleGroup[], input: DeliverInput): PendingRecord | undefined {
    if (!this.#current(input)) return undefined
    const free = groups
      .filter((group) => {
        const key = groupKey(input.agentId, input.nodeId, input.workspace, group.key)
        return !this.#delivered.has(key) && !this.#pending.has(key)
      })
      .slice(0, MAX_EXAMPLE_GROUPS)
    if (free.length === 0) return undefined
    const record: PendingRecord = {
      agentId: input.agentId,
      nodeId: input.nodeId,
      workspace: input.workspace,
      groups: free,
    }
    for (const group of free) {
      this.#pending.set(groupKey(input.agentId, input.nodeId, input.workspace, group.key), record)
    }
    return record
  }

  /** Turn a successful append into delivery history for every group it contained. */
  #commit(record: PendingRecord): void {
    for (const group of record.groups) {
      const key = groupKey(record.agentId, record.nodeId, record.workspace, group.key)
      if (this.#pending.get(key) !== record) continue
      this.#pending.delete(key)
      this.#delivered.set(key, {
        agentId: record.agentId,
        nodeId: record.nodeId,
        workspace: record.workspace,
        group: group.key,
      })
    }
  }

  /** Release a claim that did not produce a message. */
  #release(record: PendingRecord): void {
    for (const group of record.groups) {
      const key = groupKey(record.agentId, record.nodeId, record.workspace, group.key)
      if (this.#pending.get(key) === record) this.#pending.delete(key)
    }
  }
}

/** The last segment of a node-native path, on either separator convention. */
function fileNameOf(targetPath: string): string {
  const index = Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'))
  return index < 0 ? targetPath : targetPath.slice(index + 1)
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
const MARKERS = markerSet()

/** Ask the node which root markers exist below one root. */
async function presentEntries(
  link: RemoteLink,
  agentId: string,
  root: string,
  grantRoots: readonly string[],
): Promise<PresentEntries | undefined> {
  const [visible, hidden] = await Promise.all([
    visibleEntries(link, agentId, root, grantRoots),
    hiddenEntries(link, agentId, root, grantRoots),
  ])
  if (visible === undefined) return undefined
  return { root: visible.root, entries: new Set([...visible.entries, ...hidden]) }
}

/** One `search.glob` for every visible marker, filtered to the root locally. */
async function visibleEntries(
  link: RemoteLink,
  agentId: string,
  root: string,
  grantRoots: readonly string[],
): Promise<PresentEntries | undefined> {
  const raw = await link.request(
    METHOD_SEARCH_GLOB,
    { path: root, pattern: MARKERS.pattern, max_results: LSP_HINT_MAX_MATCHES },
    { deadlineMs: LSP_HINT_DEADLINE_MS, agent: agentId, grantRoots },
  )
  const result = narrowGlob(raw)
  if (result === undefined) return undefined
  const entries = new Set<string>()
  for (const match of result.matches) {
    const relative = relativeEntry(result.path, match)
    if (relative !== undefined && relative.length > 0) entries.add(relative)
  }
  return { root: result.path, entries }
}

/** One stat per hidden marker; a missing or unreadable path is simply absent. */
async function hiddenEntries(
  link: RemoteLink,
  agentId: string,
  root: string,
  grantRoots: readonly string[],
): Promise<readonly string[]> {
  const found: string[] = []
  for (let at = 0; at < MARKERS.hidden.length; at += STAT_CONCURRENCY) {
    const chunk = MARKERS.hidden.slice(at, at + STAT_CONCURRENCY)
    const results = await Promise.all(
      chunk.map(async (name): Promise<string | undefined> => {
        try {
          await link.request(
            METHOD_FS_STAT,
            { path: joinRoot(root, name) },
            { deadlineMs: LSP_HINT_DEADLINE_MS, agent: agentId, grantRoots },
          )
          return name
        } catch {
          return undefined
        }
      }),
    )
    for (const name of results) if (name !== undefined) found.push(name)
  }
  return found
}

/** One target-native path below `root`, using the separator the root spells. */
function joinRoot(root: string, name: string): string {
  const separator =
    root.endsWith('/') || root.endsWith('\\')
      ? ''
      : root.includes('\\') && !root.includes('/')
        ? '\\'
        : '/'
  return `${root}${separator}${name.split('/').join(separator || '/')}`
}

/** One configuration stat: a size to check, a missing file, or a decision to stop. */
type ConfigStat = { readonly size: number } | 'absent' | 'abandoned'

/** Whether a thrown node error means "this path does not exist". */
function isMissingPath(error: unknown): boolean {
  if (!isSigilError(error)) return false
  const data = error.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  return 'reason' in data && data.reason === 'not_found'
}

/** Stat the workspace configuration path. */
async function statConfig(
  link: RemoteLink,
  agentId: string,
  path: string,
  grantRoots: readonly string[],
): Promise<ConfigStat> {
  try {
    const raw = await link.request(
      METHOD_FS_STAT,
      { path },
      { deadlineMs: LSP_HINT_DEADLINE_MS, agent: agentId, grantRoots },
    )
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'abandoned'
    if (!('size' in raw)) return 'abandoned'
    const { size } = raw
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return 'abandoned'
    return { size }
  } catch (error) {
    return isMissingPath(error) ? 'absent' : 'abandoned'
  }
}

/**
 * Read one configuration whole, or abandon the hint.
 *
 * The limits are about not building a suggestion from a file this side did not
 * actually see: a truncated read, a large file or more lines than the budget all
 * mean "not understood", never "no servers".
 * @param link - the node link.
 * @param agentId - audit label.
 * @param path - node-native configuration path.
 * @param grantRoots - the roots the triggering call was confined to.
 * @returns the file text, or `undefined` when it cannot be read whole.
 */
async function readWholeConfig(
  link: RemoteLink,
  agentId: string,
  path: string,
  grantRoots: readonly string[],
): Promise<string | undefined> {
  let raw: unknown
  try {
    raw = await link.request(
      METHOD_FS_READ,
      { path, offset: 1, limit: CONFIG_MAX_LINES },
      { deadlineMs: LSP_HINT_DEADLINE_MS, agent: agentId, grantRoots },
    )
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  if (!('lines' in raw) || !('totalLines' in raw)) return undefined
  const { lines, totalLines } = raw
  if (!Array.isArray(lines) || typeof totalLines !== 'number') return undefined
  if (totalLines > CONFIG_MAX_LINES || lines.length !== totalLines) return undefined
  const text: string[] = []
  for (const line of lines) {
    if (typeof line !== 'object' || line === null || Array.isArray(line)) return undefined
    if (!('text' in line) || typeof line.text !== 'string') return undefined
    text.push(line.text)
  }
  return text.join('\n')
}

/** The declarations and mode one parsed configuration carries. */
export interface ParsedConfig {
  readonly mode: Exclude<ConfigMode, 'create-file'>
  readonly declarations: ServerDeclarations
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
    return { mode: 'add-servers', declarations: new Map<string, ServerDeclaration>() }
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

/**
 * Read `.lsp.json` into declarations and the message mode.
 *
 * A visible `lsp.json` is never stat'd or read: the node ignores it, so a
 * workspace whose only configuration is that file is indistinguishable from one
 * with no configuration at all.
 */
async function readConfig(
  link: RemoteLink,
  agentId: string,
  root: string,
  grantRoots: readonly string[],
): Promise<ConfigProbe> {
  const path = joinRoot(root, CONFIG_FILE)
  const stat = await statConfig(link, agentId, path, grantRoots)
  if (stat === 'abandoned') return { kind: 'abandoned' }
  if (stat === 'absent') {
    return {
      kind: 'config',
      config: { mode: 'create-file', declarations: new Map<string, ServerDeclaration>() },
    }
  }
  if (stat.size > CONFIG_MAX_BYTES) return { kind: 'abandoned' }
  const text = await readWholeConfig(link, agentId, path, grantRoots)
  if (text === undefined) return { kind: 'abandoned' }
  const parsed = parseWorkspaceConfig(text)
  if (parsed === undefined) return { kind: 'abandoned' }
  return { kind: 'config', config: parsed }
}

/** One `search.glob` answer, narrowed to what a hint reads. */
function narrowGlob(
  raw: unknown,
): { readonly path: string; readonly matches: readonly string[] } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  if (!('path' in raw) || typeof raw.path !== 'string' || raw.path.length === 0) return undefined
  if (!('matches' in raw) || !Array.isArray(raw.matches)) return undefined
  const matches: string[] = []
  for (const match of raw.matches) {
    if (typeof match !== 'object' || match === null || Array.isArray(match)) continue
    if ('path' in match && typeof match.path === 'string') matches.push(match.path)
  }
  return { path: raw.path, matches }
}

/**
 * One workspace's canonical root, as the node reports it.
 *
 * Addressed by node, workspace and name, so it carries no grant roots: the node
 * authorizes the lookup itself, exactly as it does for `res status`.
 */
async function workspaceRoot(
  link: RemoteLink,
  agentId: string,
  workspace: string,
): Promise<string | undefined> {
  const raw = await link.request(
    METHOD_WORKSPACE_STATUS,
    { name: workspace },
    { deadlineMs: LSP_HINT_DEADLINE_MS, agent: agentId },
  )
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  if (!('path' in raw) || typeof raw.path !== 'string' || raw.path.length === 0) return undefined
  return raw.path
}

/** A matcher's path relative to the searched root, with `/` separators. */
function relativeEntry(root: string, candidate: string): string | undefined {
  const base = root.split('\\').join('/')
  const path = candidate.split('\\').join('/')
  const prefix = base.endsWith('/') ? base : `${base}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : undefined
}

/**
 * Compose one hint message.
 * @param input.node - registry node name.
 * @param input.workspace - workspace name.
 * @param input.config - what the workspace file declares and how to phrase the block.
 * @param input.groups - the candidate groups this message actually contains.
 * @param input.fileName - the mutated file, for a mutation-triggered hint.
 * @param input.mode - why the hint was produced.
 * @returns the message, or `undefined` when nothing matches.
 */
function renderHint(input: {
  readonly node: string
  readonly workspace: string
  readonly config: ConfigState
  readonly groups: readonly ExampleGroup[]
  readonly fileName?: string
  readonly mode: HintTrigger
}): string | undefined {
  const { node, workspace, config, groups } = input
  if (groups.length === 0) return undefined

  const address = formatWorkspacePath({ node, name: workspace })
  const target = `${address}/${CONFIG_FILE}`
  const appending = config.mode === 'append-entries'
  const together = groups
    .filter((group) => group.members.length === 1)
    .flatMap((group) => group.members)
  const alternatives = groups.filter((group) => group.members.length > 1)

  const lines: string[] = [LSP_HINT_LABEL, '']
  if (input.mode === 'open') {
    lines.push(
      config.mode === 'create-file'
        ? `Workspace \`${workspace}\` on node \`${node}\` has no \`${CONFIG_FILE}\`, and these example servers match its root but are not declared anywhere.`
        : `These example servers match the root of workspace \`${workspace}\` on node \`${node}\` but are not declared in \`${CONFIG_FILE}\`.`,
    )
  } else {
    lines.push(
      `A write or edit of \`${input.fileName ?? ''}\` in workspace \`${workspace}\` on node \`${node}\` matched these example servers, none of which the workspace declares yet.`,
    )
  }
  lines.push('Nothing was written, no server was started, and this message is advice only.')
  lines.push('')
  lines.push(
    'The `command` and `args` below are examples copied from the bundled OMP preset table, not an installation. Grimoire never downloads or installs a language server, the program must already exist on this node, and its name or path can differ per node — check it first (for example `shell: command -v <program>`).',
  )
  lines.push('')
  if (config.mode === 'create-file') {
    lines.push(`Create \`${target}\` with these entries:`)
  } else if (config.mode === 'add-servers') {
    lines.push(
      `\`${target}\` exists but has no \`servers\` object. Add the object below at its top level, keeping every other top-level field unchanged:`,
    )
  } else {
    lines.push(
      `Append only these entries inside the existing \`servers\` object of \`${target}\`, and leave every other entry in that file unchanged:`,
    )
  }
  if (together.length > 0) {
    lines.push('', '```json', exampleText(together, appending), '```')
  }
  for (const group of alternatives) {
    lines.push('', ...renderAlternatives(group, appending))
  }
  lines.push(
    '',
    'After writing it, run `res reload` for this workspace: nothing is started now, and servers start lazily on the next matching write, edit or lsp diagnostics.',
  )
  return lines.join('\n')
}

/** One group of alternatives: an explicit choice, never a combined plan. */
function renderAlternatives(group: ExampleGroup, appending: boolean): string[] {
  const lines = [
    `For \`${group.key}\`, choose exactly ONE of these (OR). They are alternatives for the same language, not additions; pick the one the node's installed tool supports.`,
  ]
  group.members.forEach((member, index) => {
    if (index > 0) lines.push('', 'OR')
    const label = String.fromCharCode(65 + index)
    lines.push(
      '',
      `Option ${label} — \`${member.name}\`:`,
      '```json',
      exampleText([member], appending),
      '```',
    )
  })
  return lines
}
