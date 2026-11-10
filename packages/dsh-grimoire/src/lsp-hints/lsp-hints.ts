/**
 * LSP configuration advice.
 *
 * A workspace starts with no language servers: weaved reads only the workspace's
 * own `.lsp.json`, and nothing is merged in from anywhere else. A visible
 * `lsp.json` is not read at all, so a workspace that has only one is treated
 * exactly like a workspace with no configuration file. That is correct but easy
 * to miss, so the `open` of a workspace and every successful `write`/`edit` carry
 * one `lsp-config` advisory: Arcanist checks — through the node's existing
 * `workspace.status`, `search.glob`, `fs.stat` and `fs.read` methods — which
 * bundled example presets match the root and which the workspace already
 * declares. The advisory rides beside the tool's value; nothing is appended to
 * the conversation and nothing is written to a node.
 *
 * Every path it reads is read through the node that triggered it: the `open`,
 * `write` or `edit` already resolved the node and workspace, and the advice
 * request names both plus the node identity they belong to. The connection is
 * resolved from that identity, never from the alias, so a replaced node is never
 * asked over the previous machine's socket. `workspace.status` is addressed by
 * name and needs only the node.
 *
 * Selection is driven by exactly two facts: the declarations in the workspace's
 * current configuration file, and the markers/file name observed for this
 * advisory. A declaration is user intent — `disabled` included — so a declared
 * `my-rs` that claims `.rs` means the Rust language is configured and the bundled
 * `rust-analyzer` is not suggested. Nothing here consults running services or
 * probes a binary.
 *
 * The message is advice only. It is labelled `LSP CONFIG EXAMPLE — NOT APPLIED`,
 * it says the programs are examples that may differ per node, and nothing here
 * ever writes a file or starts a server. Advice never adds a wire method.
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
 * configuration, an unadopted example, or a `close` + re-open does not repeat it.
 * Forgetting the agent or node identity clears it; an agent's `compaction/end`
 * clears only that agent's delivered groups. A probe first reads the candidates,
 * then atomically claims the groups that are neither delivered nor pending; the
 * groups an advisory was composed from are marked only when that advisory is
 * returned, so a failed probe, an unreadable or invalid configuration, a trigger
 * no group matched, an agent disposed or a node identity replaced under the same
 * alias releases the claim and consumes nothing.
 */
import type { Logger } from '@deepseek-ai/cordis'
import {
  LspConfig,
  type Advisory,
  type AdviceInput,
  type AdviceProvider,
  type LspConfigBlock,
  type LspConfigMode,
} from 'arcanist'
import type { RemoteLink } from '#dsh-grimoire/tools/link'
import {
  exampleGroups,
  exampleText,
  MAX_EXAMPLE_GROUPS,
  TABLE,
  type ExampleGroup,
  type ServerDeclaration,
  type ServerDeclarations,
} from '#dsh-grimoire/lsp-hints/presets'
import {
  describeError,
  isSigilError,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
  type LinkRequestOptions,
} from 'sigil'

/** The label every advisory starts with; the model must never mistake it for a change. */
export const LSP_HINT_LABEL = 'LSP CONFIG EXAMPLE — NOT APPLIED'

/** Relative budget for each detection request. */
export const LSP_HINT_DEADLINE_MS = 10_000

/** Upper bound on marker entries one detection glob may return. */
export const LSP_HINT_MAX_MATCHES = 200

/** How many hidden-marker stats may be in flight at once. */
const STAT_CONCURRENCY = 8

/** The only configuration file a workspace can declare language servers in. */
const CONFIG_FILE = '.lsp.json'

/** A configuration file larger than this is not read for an advisory. */
const CONFIG_MAX_BYTES = 256 * 1024

/** A configuration file with more lines than this is not read for an advisory. */
const CONFIG_MAX_LINES = 256

/** What an advisory is triggered by; only the message wording distinguishes them. */
type HintTrigger = 'open' | 'mutation'

/** The facts every node request of one `collect` carries. */
interface RequestScope {
  /** Audit label named on every request. */
  readonly agentId: string
  /** Budget this collection was given: it bounds the collection and each request. */
  readonly deadlineMs: number
  /** The tool call's cancellation, so a cancelled call stops asking. */
  readonly signal: AbortSignal
}

/** One group already delivered to one agent; kept until the agent or node is forgotten. */
interface DeliveredRecord {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  readonly group: string
}

/**
 * One probe's standing: the tokens its agent and node identity were pinned to.
 *
 * A token is replaced only by forgetting its subject, so a probe captured before
 * one can neither deliver, mark, nor release a newer identity's claim.
 */
interface ProbeScope {
  readonly agentId: string
  readonly nodeId: string
  readonly agentToken: symbol
  readonly nodeToken: symbol
}

/** One probe's claim over the groups it is about to advise; its identity is the record. */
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

/** The workspace configuration as an advisory sees it. */
interface ConfigState {
  readonly mode: LspConfigMode
  readonly declarations: ServerDeclarations
}

/** One configuration read: usable or abandoned. */
type ConfigProbe =
  | { readonly kind: 'config'; readonly config: ConfigState }
  | { readonly kind: 'abandoned' }

/** The group key one advisory section is deduplicated by. */
function groupKey(agentId: string, nodeId: string, workspace: string, group: string): string {
  return JSON.stringify([agentId, nodeId, workspace, group])
}

/**
 * The process-wide LSP advice state: groups already delivered, and the probes
 * currently claiming them.
 *
 * Delivery is scoped to `agent × node identity × workspace × (alternativeGroup ??
 * serverName)`: an unchanged configuration, a later edit, or a `close`/`re-open`
 * does not reopen a delivered group. Forgetting the agent or node identity clears
 * that history; `compaction/end` clears only the compacted agent's delivered
 * groups so a later trigger can advise again. A probe reads the candidates before
 * it claims anything, and marks a group only when its advisory is returned, so a
 * trigger that finds nothing consumes nothing.
 */
export class LspConfigAdvice implements AdviceProvider {
  readonly #enabled: boolean
  readonly #link: (nodeId: string) => RemoteLink | undefined
  readonly #log: Logger
  /** Agent token per live agent; removed by `forgetAgent`. */
  readonly #agents = new Map<string, symbol>()
  /** Node identity token per live identity; removed by `forgetNode`. */
  readonly #nodes = new Map<string, symbol>()
  /** Groups already delivered, keyed by agent/node/workspace/group. */
  readonly #delivered = new Map<string, DeliveredRecord>()
  /** Groups a probe is currently about to advise, same key space. */
  readonly #pending = new Map<string, PendingRecord>()

  constructor(options: {
    /** `lsp.configHints`; when false, no detection request is made at all. */
    readonly enabled: boolean
    /** The connection one node identity is currently served by. */
    readonly link: (nodeId: string) => RemoteLink | undefined
    readonly log: Logger
  }) {
    this.#enabled = options.enabled
    this.#link = options.link
    this.#log = options.log
  }

  /**
   * One successful `open`, `write` or `edit`, turned into advice.
   *
   * The work happens inside the call that triggered it, because the tool's result
   * is where the advice has to be. Nothing here can fail that call: a missing
   * connection, an unreadable root or configuration, a cancelled probe and an
   * unexpected error all answer an empty list.
   * @param input - the facts the successful call offered.
   * @returns the advice for this trigger, or an empty list.
   */
  async collect(input: AdviceInput): Promise<readonly Advisory[]> {
    if (!this.#enabled) return []
    const link = this.#link(input.nodeId)
    if (link === undefined) return []
    const request: RequestScope = {
      agentId: input.agentId,
      deadlineMs: input.deadlineMs ?? LSP_HINT_DEADLINE_MS,
      signal: input.signal,
    }
    const probe: ProbeScope = {
      agentId: input.agentId,
      nodeId: input.nodeId,
      agentToken: this.#agentToken(input.agentId),
      nodeToken: this.#nodeToken(input.nodeId),
    }
    // The file name is what the example table's file types are matched against; an
    // `open` names no file, so its selection is driven by the root markers alone.
    const fileName = input.tool === 'workspace' ? undefined : fileNameOf(input.path ?? '')
    let record: PendingRecord | undefined
    try {
      const root = await workspaceRoot(link, request, input.workspace)
      if (root === undefined) return []
      const [present, config] = await Promise.all([
        presentEntries(link, request, root),
        readConfig(link, request, root),
      ])
      if (present === undefined || config.kind === 'abandoned') return []
      if (!this.#current(probe)) return []
      const groups = exampleGroups({
        table: TABLE,
        declared: config.config.declarations,
        present: present.entries,
        // The render cap applies after delivered/pending groups are removed; a
        // capped list here would leave groups beyond it permanently unreachable.
        limit: Number.MAX_SAFE_INTEGER,
        ...(fileName === undefined ? {} : { fileName }),
      })
      if (groups.length === 0) return []
      record = this.#claim(groups, probe, input.workspace)
      if (record === undefined) return []
      const text = renderHint({
        node: input.node,
        workspace: input.workspace,
        config: config.config,
        groups: record.groups,
        ...(fileName === undefined ? {} : { fileName }),
        mode: input.trigger === 'open' ? 'open' : 'mutation',
      })
      if (text === undefined) return []
      const advisory = new LspConfig({
        text,
        data: {
          node: input.node,
          workspace: input.workspace,
          path: CONFIG_FILE,
          mode: config.config.mode,
          missing: record.groups.flatMap((group) => group.members.map((member) => member.name)),
          example: offerBlocks(record.groups, config.config.mode === 'append-entries'),
        },
      })
      // This advisory is about to ride the tool's result, so this trigger consumes
      // exactly the groups it contains and no later trigger repeats them.
      this.#commit(record)
      record = undefined
      return [advisory]
    } catch (error) {
      this.#log.warn(`arcanist: LSP configuration advice failed: ${describeError(error)}`)
      return []
    } finally {
      if (record !== undefined) this.#release(record)
    }
  }

  /**
   * Forget what this agent was told before compaction removed those messages.
   * Agent and node tokens and pending probes stay intact; advice that lands after
   * a compaction may therefore be given once more, which is cheaper than losing
   * the reminder forever.
   */
  compacted(agentId: string): void {
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every delivered group and pending probe one agent owns, and remove its
   * token so an in-flight probe for the previous agent cannot mark a later agent
   * that reuses the same id.
   */
  forgetAgent(agentId: string): void {
    this.#agents.delete(agentId)
    this.#cancel((record) => record.agentId === agentId)
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every delivered group and pending probe one node identity owns, and
   * remove its token. Called on identity replacement: the previous `node_id` no
   * longer names the machine behind the alias, so nothing filed under it may
   * answer again, and the identity is re-armed for the machine that replaced it.
   */
  forgetNode(nodeId: string): void {
    this.#nodes.delete(nodeId)
    this.#cancel((record) => record.nodeId === nodeId)
    this.#forgetDelivered((record) => record.nodeId === nodeId)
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

  /** The node identity's current token, created on first use. */
  #nodeToken(nodeId: string): symbol {
    let token = this.#nodes.get(nodeId)
    if (token === undefined) {
      token = Symbol('node')
      this.#nodes.set(nodeId, token)
    }
    return token
  }

  /** Whether a probe's agent and node tokens are both still current. */
  #current(probe: ProbeScope): boolean {
    return (
      this.#agents.get(probe.agentId) === probe.agentToken &&
      this.#nodes.get(probe.nodeId) === probe.nodeToken
    )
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

  /** Atomically claim the candidate groups that are neither delivered nor pending. */
  #claim(
    groups: readonly ExampleGroup[],
    probe: ProbeScope,
    workspace: string,
  ): PendingRecord | undefined {
    if (!this.#current(probe)) return undefined
    const free = groups
      .filter((group) => {
        const key = groupKey(probe.agentId, probe.nodeId, workspace, group.key)
        return !this.#delivered.has(key) && !this.#pending.has(key)
      })
      .slice(0, MAX_EXAMPLE_GROUPS)
    if (free.length === 0) return undefined
    const record: PendingRecord = {
      agentId: probe.agentId,
      nodeId: probe.nodeId,
      workspace,
      groups: free,
    }
    for (const group of free) {
      this.#pending.set(groupKey(probe.agentId, probe.nodeId, workspace, group.key), record)
    }
    return record
  }

  /** Turn a returned advisory into delivery history for every group it contained. */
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

  /** Release a claim that did not produce advice. */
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
 * The blocks one advisory offers, in the order `render()` prints them.
 *
 * Entry-only groups may share one document, because each is a different language.
 * An alternative group is always one block per option: they are alternatives for
 * the same language, never additions, and printing them together would tell the
 * model to declare both.
 */
function offerBlocks(groups: readonly ExampleGroup[], appending: boolean): LspConfigBlock[] {
  const blocks: LspConfigBlock[] = []
  const together = groups.filter((group) => group.members.length === 1)
  if (together.length > 0) {
    const members = together.flatMap((group) => group.members)
    blocks.push({
      groups: together.map((group) => group.key),
      servers: members.map((member) => member.name),
      text: exampleText(members, appending),
    })
  }
  for (const group of groups) {
    if (group.members.length < 2) continue
    for (const member of group.members) {
      blocks.push({
        groups: [group.key],
        servers: [member.name],
        text: exampleText([member], appending),
      })
    }
  }
  return blocks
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

/** The options every detection request carries. */
function requestOptions(request: RequestScope): LinkRequestOptions {
  return {
    deadlineMs: request.deadlineMs,
    agent: request.agentId,
    signal: request.signal,
  }
}

/** Ask the node which root markers exist below one root. */
async function presentEntries(
  link: RemoteLink,
  request: RequestScope,
  root: string,
): Promise<PresentEntries | undefined> {
  const [visible, hidden] = await Promise.all([
    visibleEntries(link, request, root),
    hiddenEntries(link, request, root),
  ])
  if (visible === undefined) return undefined
  return { root: visible.root, entries: new Set([...visible.entries, ...hidden]) }
}

/** One `search.glob` for every visible marker, filtered to the root locally. */
async function visibleEntries(
  link: RemoteLink,
  request: RequestScope,
  root: string,
): Promise<PresentEntries | undefined> {
  const raw = await link.request(
    METHOD_SEARCH_GLOB,
    { path: root, pattern: MARKERS.pattern, max_results: LSP_HINT_MAX_MATCHES },
    requestOptions(request),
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
  request: RequestScope,
  root: string,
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
            requestOptions(request),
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
  request: RequestScope,
  path: string,
): Promise<ConfigStat> {
  try {
    const raw = await link.request(METHOD_FS_STAT, { path }, requestOptions(request))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'abandoned'
    if (!('size' in raw)) return 'abandoned'
    const { size } = raw
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return 'abandoned'
    return { size }
  } catch (error) {
    return isMissingPath(error) ? 'absent' : 'abandoned'
  }
}

/** The marker the node puts in front of every folded continuation. */
const CONTINUATION = '↳'

/**
 * Undo the display fold of one file read.
 *
 * The node wraps a long real line into segments and marks every continuation with
 * [`CONTINUATION`] at the start of its line. A JSON line cannot begin with that
 * marker, so rejoining the marked lines gives back the file's own lines — which is
 * what parsing a configuration needs, because the wrap is display, not content.
 */
function unfold(text: string): string {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith(CONTINUATION) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(CONTINUATION.length)
    } else {
      lines.push(line)
    }
  }
  return lines.join('\n')
}

/**
 * Read one configuration whole, or abandon the advice.
 *
 * The limits are about not building a suggestion from a file this side did not
 * actually see: a truncated read, a large file or more lines than the budget all
 * mean "not understood", never "no servers".
 * @param link - the node link.
 * @param request - the audit label, budget and cancellation of this collection.
 * @param path - node-native configuration path.
 * @returns the file text, or `undefined` when it cannot be read whole.
 */
async function readWholeConfig(
  link: RemoteLink,
  request: RequestScope,
  path: string,
): Promise<string | undefined> {
  let raw: unknown
  try {
    raw = await link.request(
      METHOD_FS_READ,
      { path, selector: [`1-${CONFIG_MAX_LINES}`, 'raw'] },
      requestOptions(request),
    )
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  if (!('text' in raw) || !('total_lines' in raw)) return undefined
  const { text, total_lines, truncated, last_line } = raw as Record<string, unknown>
  if (typeof text !== 'string' || typeof total_lines !== 'number') return undefined
  if (typeof truncated !== 'boolean' || typeof last_line !== 'number') return undefined
  if (total_lines > CONFIG_MAX_LINES || truncated || last_line !== total_lines) return undefined
  return unfold(text)
}

/** The declarations and mode one parsed configuration carries. */
export interface ParsedConfig {
  readonly mode: Exclude<LspConfigMode, 'create-file'>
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
  request: RequestScope,
  root: string,
): Promise<ConfigProbe> {
  const path = joinRoot(root, CONFIG_FILE)
  const stat = await statConfig(link, request, path)
  if (stat === 'abandoned') return { kind: 'abandoned' }
  if (stat === 'absent') {
    return {
      kind: 'config',
      config: { mode: 'create-file', declarations: new Map<string, ServerDeclaration>() },
    }
  }
  if (stat.size > CONFIG_MAX_BYTES) return { kind: 'abandoned' }
  const text = await readWholeConfig(link, request, path)
  if (text === undefined) return { kind: 'abandoned' }
  const parsed = parseWorkspaceConfig(text)
  if (parsed === undefined) return { kind: 'abandoned' }
  return { kind: 'config', config: parsed }
}

/** One `search.glob` answer, narrowed to what an advisory reads. */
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
 * Addressed by node and workspace name, so it needs only the node, exactly as
 * `workspace status` does. An `open` does not carry the root on the advice
 * request: one status read is the same answer for both triggers, and a node that
 * reports no root leaves nothing to detect below.
 */
async function workspaceRoot(
  link: RemoteLink,
  request: RequestScope,
  workspace: string,
): Promise<string | undefined> {
  const raw = await link.request(
    METHOD_WORKSPACE_STATUS,
    { name: workspace },
    requestOptions(request),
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

  // The model addresses a file by field, so the hint names the same three
  // coordinates a `read`/`write` call takes instead of an address to unpack.
  const target = `node=${node} workspace=${workspace} path=${CONFIG_FILE}`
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
    `After writing it, reload that workspace with the \`workspace\` tool: \`{action: "reload", node: "${node}", name: "${workspace}"}\` — nothing is started now, and servers start lazily on the next matching write, edit or lsp diagnostics.`,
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
