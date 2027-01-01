import {
  isSigilError,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

import {
  CONFIG_FILE,
  emptyDeclarations,
  MARKERS,
  parseWorkspaceConfig,
} from '#dsh-grimoire/lsp-hints/config'
import { unfold } from '#dsh-grimoire/lsp-hints/render'

import type { LinkRequestOptions } from 'sigil'

import type { ConfigState } from '#dsh-grimoire/lsp-hints/config'
import type { RemoteLink } from '#dsh-grimoire/tools/link'

/** Relative budget for each detection request. */
export const LSP_HINT_DEADLINE_MS = 10_000

/** Upper bound on marker entries one detection glob may return. */
export const LSP_HINT_MAX_MATCHES = 200

/** How many hidden-marker stats may be in flight at once. */
const STAT_CONCURRENCY = 8

/** A configuration file larger than this is not read for an advisory. */
const CONFIG_MAX_BYTES = 256 * 1024

/** A configuration file with more lines than this is not read for an advisory. */
const CONFIG_MAX_LINES = 256

/** The facts every node request of one `collect` carries. */
export interface RequestScope {
  /** Audit label named on every request. */
  readonly agentId: string
  /** Budget this collection was given: it bounds the collection and each request. */
  readonly deadlineMs: number
  /** The tool call's cancellation, so a cancelled call stops asking. */
  readonly signal: AbortSignal
}

/** The entries that exist below one root, plus the root the node canonicalized. */
interface PresentEntries {
  readonly root: string
  readonly entries: ReadonlySet<string>
}

/** One configuration read: usable or abandoned. */
type ConfigProbe =
  | { readonly kind: 'config'; readonly config: ConfigState }
  | { readonly kind: 'abandoned' }

/** Everything one probe saw of a workspace, or nothing to advise on. */
export interface Observation {
  /** The canonical workspace root, as the node reports it. */
  readonly root: string
  readonly present: PresentEntries
  readonly config: ConfigState
}

/**
 * Read one workspace through its node, without keeping anything between calls.
 *
 * Nothing here reads or writes the advice ledger: the answer is the whole of what
 * this probe observed, and the caller decides what to do with it.
 * @param link - the connection the triggering tool call already resolved.
 * @param request - the audit label, budget and cancellation of this collection.
 * @param workspace - the workspace name the node addresses status by.
 * @returns what the workspace has, or `undefined` when there is nothing to advise.
 */
export async function observe(
  link: RemoteLink,
  request: RequestScope,
  workspace: string,
): Promise<Observation | undefined> {
  const root = await workspaceRoot(link, request, workspace)
  if (root === undefined) return undefined
  const [present, config] = await Promise.all([
    presentEntries(link, request, root),
    readConfig(link, request, root),
  ])
  if (present === undefined || config.kind === 'abandoned') return undefined
  return { root, present, config: config.config }
}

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
    // oxlint-disable-next-line no-await-in-loop -- Drain each batch before starting the next to enforce STAT_CONCURRENCY.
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
      config: { mode: 'create-file', declarations: emptyDeclarations() },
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
