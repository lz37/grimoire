/**
 * The model-facing `glob` and `grep`, redirected to one node.
 *
 * Both tools keep the native surface the model already uses — `pattern`, an
 * optional `include` for `grep`, and the native result shapes `{ root, paths }`
 * and `{ matches: [{ path, lineNumber, line }] }` — and change only where the
 * bytes come from. Three remote fields are added to that shape: `truncated`,
 * `workspace` when the node named one, and `resource`, the `res://fs` path the
 * call addressed. `path` is required here and must be a concrete
 * `res://fs/<node>/abs/...` or `res://fs/<node>/ws/<workspace>/...` address: the
 * native default (the session workspace on this machine) has no remote meaning,
 * so there is no default. A wildcard anywhere in `path` is refused with
 * `scope_invalid` before any request exists — fanning out across nodes is the
 * `res search` scope's job, not a single-node tool's.
 *
 * The wire carries one `search.glob` or `search.grep` request: the parsed
 * path, the optional workspace the path is relative to, `max_results`, and for
 * `grep` the optional `include` filter and `ignore_case`. The node owns pattern
 * semantics, traversal, ordering, ignore rules, and the cap, so this side never
 * re-implements a matcher and never walks a tree. What it does own is the cap's
 * bound: `limit` (wire `max_results`) must be an integer in `1..=1000`, and a
 * value outside it is `bad_frame` instead of a silent clamp.
 *
 * A result is narrowed field by field; anything else is `upstream_error` with
 * `data.reason: invalid_result`, never a partial answer and never a local
 * search. A node failure is re-raised with the node's own code, and with its
 * `data` and `cause` intact, so `ws_unknown`, `path_denied`, or `timeout` reach
 * the model as the repair it names.
 *
 * Paths stay the node's native absolute paths: they are what `read` and
 * `bash` take next, and this side cannot know how a workspace path maps onto
 * them. Only the workspace association is spelled as a `res://ws` address, in a
 * trailing note, because that is the address the model copies.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SigilError, isSigilError } from './errors.js'
import { parseFsSearchPath } from './fs-path.js'
import { resolveRemoteNode, type RemoteFsDeps } from './fs-remote.js'
import {
  MAX_SEARCH_RESULTS,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  type EntryKind,
  type SearchGlobParams,
  type SearchGrepParams,
} from './protocol.gen.js'
import { formatWorkspacePath, isWorkspaceName } from './res-path.js'

/** Model-visible tool name; it replaces the native `glob` in every agent scope. */
export const GLOB_TOOL_NAME = 'glob'

/** Model-visible tool name; it replaces the native `grep` in every agent scope. */
export const GREP_TOOL_NAME = 'grep'

/** Matches returned when the model does not name a cap. */
export const SEARCH_DEFAULT_LIMIT = 50

/** Largest cap one call may request, which is also the frozen wire bound. */
export const SEARCH_MAX_LIMIT = MAX_SEARCH_RESULTS

/** Relative deadline for one `search.*`, matching the documented search budget. */
export const SEARCH_DEADLINE_MS = 30_000

/**
 * `data.reason` this side attaches to a node answer that is not a search result.
 *
 * The wire's frozen reason table has no entry for "the answer did not parse":
 * `upstream_error` is already the code for a node fault, and this discriminator
 * is what tells our own shape check apart from a fault the node reported.
 */
export const REASON_INVALID_RESULT = 'invalid_result'

/**
 * Everything the search tools read from their owner.
 *
 * It is the filesystem surface's own dependency record because routing an
 * address to a node is exactly `resolveRemoteNode`, and a second resolution path
 * would let the two disagree about which failures a missing node reports.
 */
export type SearchToolDeps = RemoteFsDeps

/** One `glob` call, already validated by the parameter schema. */
interface GlobArguments {
  readonly pattern: string
  readonly path: string
  readonly limit?: number
}

/** One `grep` call, already validated by the parameter schema. */
interface GrepArguments {
  readonly pattern: string
  readonly path: string
  readonly include?: string
  readonly ignore_case?: boolean
  readonly limit?: number
}

/** Where one search runs, once its root and cap are resolved. */
interface SearchPlan {
  readonly node: string
  /** Target-native absolute path, or the workspace-relative root `.`. */
  readonly path: string
  /** Workspace the path is relative to, or undefined for an absolute root. */
  readonly workspace: string | undefined
  /** Wire `max_results`: the model's cap or the default. */
  readonly maxResults: number
}

/** One `glob` result in the native shape plus the remote fields. */
type GlobValue = {
  /** Canonical absolute root on the node the walk started at. */
  readonly root: string
  /** Matched entry paths, absolute on the node. */
  readonly paths: string[]
  /** Whether the node stopped at the cap, so more entries may match. */
  readonly truncated: boolean
  /** Workspace the node associated with the root, when it named one. */
  readonly workspace?: string
  /** The `res://fs` path this call addressed, exactly as the model wrote it. */
  readonly resource: string
}

/** One matched line, in the native `grep` spelling. */
interface GrepLine {
  readonly path: string
  readonly lineNumber: number
  readonly line: string
}

/** One `grep` result in the native shape plus the remote fields. */
type GrepValue = {
  readonly matches: GrepLine[]
  /** Whether the node stopped at the cap, so more lines may match. */
  readonly truncated: boolean
  /** Workspace the node associated with the root, when it named one. */
  readonly workspace?: string
  /** The `res://fs` path this call addressed, exactly as the model wrote it. */
  readonly resource: string
}

/** What kind of entry a path names, validated the way the wire declares it. */
function isEntryKind(value: unknown): value is EntryKind {
  return value === 'file' || value === 'directory' || value === 'other'
}

/**
 * Validate the cap the schema cannot bound.
 * @param value - the model-supplied number, or undefined for the default.
 * @returns the cap when it is an integer in `1..=SEARCH_MAX_LIMIT`.
 * @throws HarnessError `bad_frame` for any other value; the wire has no clamp.
 */
function searchLimit(value: number | undefined): number {
  if (value === undefined) return SEARCH_DEFAULT_LIMIT
  if (!Number.isSafeInteger(value) || value < 1) {
    failSearch('bad_frame', `limit must be a positive integer, not ${String(value)}`)
  }
  if (value > SEARCH_MAX_LIMIT) {
    failSearch('bad_frame', `limit must be less than or equal to ${SEARCH_MAX_LIMIT}`)
  }
  return value
}

/** Failure codes this module decides before or after a request. */
type SearchFailureCode = 'bad_frame' | 'path_invalid' | 'scope_invalid' | 'upstream_error'

/**
 * Raise one search failure with a wire code the model can branch on.
 * @param code - stable wire identifier for the condition.
 * @param message - model-facing detail; free-form and never parsed.
 */
function failSearch(code: SearchFailureCode, message: string): never {
  throw new SigilError(code, message)
}

/**
 * Resolve one call's node, root, workspace, and cap.
 *
 * A wildcard is refused here rather than at parse time because the model's
 * intent ("search across nodes") is what needs answering: the address is
 * well-formed, just not single-node, and `res search` is the tool that takes it.
 *
 * @param form - which tool is reading the arguments.
 * @param args - schema-validated call arguments.
 * @returns the resolved plan.
 * @throws HarnessError `path_invalid`, `scope_invalid`, or `bad_frame` when the
 *   call cannot be addressed; no request is made.
 */
function planSearch(
  form: 'glob' | 'grep',
  args: { readonly path: string; readonly pattern: string; readonly limit?: number },
): SearchPlan {
  if (args.path.trim().length === 0) {
    failSearch(
      'path_invalid',
      `${form} needs path: pass res://fs/<node>/abs/<path> or res://fs/<node>/ws/<workspace>/<path>; nothing is searched on the local machine`,
    )
  }
  if (args.path.includes('*') || args.path.includes('?')) {
    failSearch(
      'scope_invalid',
      `${form} path ${JSON.stringify(args.path)} contains a wildcard; ${form} searches one concrete root — use res search to fan out across nodes or workspaces`,
    )
  }
  // A glob's pattern may not be blank; a grep pattern may be whitespace, which is
  // a legitimate regular expression.
  const blank = form === 'glob' ? args.pattern.trim().length === 0 : args.pattern.length === 0
  if (blank) failSearch('bad_frame', `${form} pattern must be a non-empty string`)
  const parsed = parseFsSearchPath(args.path)
  if (!parsed.ok) failSearch('path_invalid', `${form} ${parsed.detail}`)
  return {
    node: parsed.target.node,
    path: parsed.target.path,
    workspace: parsed.target.workspace,
    maxResults: searchLimit(args.limit),
  }
}

/**
 * Re-raise a failed search with the node named.
 *
 * The node's code is the failure the model must see, and its `data`/`cause` are
 * the machine-readable half (`ws_unknown` names the missing workspace only in
 * `data`). Only the message gains the node name, so a multi-node session's log
 * and the model's error agree on which machine answered.
 *
 * @param error - the caught value from one `search.*`.
 * @param node - the node the call addressed.
 * @returns the failure to throw.
 */
function searchFailure(error: unknown, node: string): unknown {
  if (!isSigilError(error)) return error
  return new SigilError(error.code, `${node}: ${error.message}`, {
    cause: error.cause,
    data: error.data,
  })
}

/** An `upstream_error` whose `data.reason` says our own shape check refused it. */
function invalidResult(method: string, node: string, detail: string): SigilError {
  return new SigilError('upstream_error', `node ${node} answered ${method} with ${detail}`, {
    data: { reason: REASON_INVALID_RESULT },
  })
}

/**
 * Narrow an opaque node result to the `glob` value this tool declares.
 *
 * The node is authoritative for every path and for `truncated`; this only checks
 * that the answer is the frozen shape. `kind` is validated because the wire
 * declares it, then dropped: the model's `paths` are the native list, and a
 * directory or an `other` entry in a file list would be visible if it were kept.
 *
 * @param raw - the node's `search.glob` result.
 * @param node - node name, for the failure message.
 * @param resource - the `res://fs` path the model wrote.
 * @returns the validated value.
 * @throws SigilError `upstream_error` with `data.reason: invalid_result`.
 */
function globResult(raw: unknown, node: string, resource: string): GlobValue {
  function malformed(detail: string): never {
    throw invalidResult(METHOD_SEARCH_GLOB, node, detail)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    malformed('a non-object result')
  const { path, matches, truncated, workspace } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof truncated !== 'boolean') malformed('no truncated flag')
  if (workspace !== undefined && (typeof workspace !== 'string' || !isWorkspaceName(workspace))) {
    malformed('an invalid workspace')
  }
  if (!Array.isArray(matches)) malformed('no matches array')
  const entries: unknown[] = matches
  const paths: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed('a malformed match')
    }
    const { path: matchedPath, kind } = entry as Record<string, unknown>
    if (typeof matchedPath !== 'string' || matchedPath.length === 0) {
      malformed('a match without a path')
    }
    if (!isEntryKind(kind)) malformed('a match without a kind')
    paths.push(matchedPath)
  }
  return {
    root: path,
    paths,
    truncated,
    ...(workspace === undefined ? {} : { workspace }),
    resource,
  }
}

/**
 * Narrow an opaque node result to the `grep` value this tool declares.
 *
 * @param raw - the node's `search.grep` result.
 * @param node - node name, for the failure message.
 * @param resource - the `res://fs` path the model wrote.
 * @returns the validated value, with the wire's `line`/`text` renamed natively.
 * @throws SigilError `upstream_error` with `data.reason: invalid_result`.
 */
function grepResult(raw: unknown, node: string, resource: string): GrepValue {
  function malformed(detail: string): never {
    throw invalidResult(METHOD_SEARCH_GREP, node, detail)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    malformed('a non-object result')
  const { path, matches, truncated, workspace } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof truncated !== 'boolean') malformed('no truncated flag')
  if (workspace !== undefined && (typeof workspace !== 'string' || !isWorkspaceName(workspace))) {
    malformed('an invalid workspace')
  }
  if (!Array.isArray(matches)) malformed('no matches array')
  const entries: unknown[] = matches
  const validated: GrepLine[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed('a malformed match')
    }
    const { path: matchedPath, line, text } = entry as Record<string, unknown>
    if (typeof matchedPath !== 'string' || matchedPath.length === 0) {
      malformed('a match without a path')
    }
    if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) {
      malformed('a match without a 1-based line')
    }
    if (typeof text !== 'string') malformed('a match without text')
    validated.push({ path: matchedPath, lineNumber: line, line: text })
  }
  return {
    matches: validated,
    truncated,
    ...(workspace === undefined ? {} : { workspace }),
    resource,
  }
}

/** The association note a search appends when the node named a workspace. */
function workspaceNote(uri: string | undefined): string {
  return uri === undefined ? '' : `\n\nworkspace: ${uri}`
}

/**
 * Render the model-facing `glob` text: the native path list, plus a footer when
 * the node stopped at the cap.
 * @param value - the validated result.
 * @param limit - the cap this call requested, which is where the node stopped.
 * @param workspaceUri - the node's workspace association, when it reported one.
 * @returns the path list and, when truncated, the reason it is short.
 */
function formatGlobText(value: GlobValue, limit: number, workspaceUri: string | undefined): string {
  const body = value.paths.length === 0 ? 'No files found' : value.paths.join('\n')
  const footer = value.truncated
    ? `\n\n(Truncated at ${limit} paths; more matched. Narrow path or pattern to see more.)`
    : ''
  return `${body}${footer}${workspaceNote(workspaceUri)}`
}

/**
 * Group matched lines by file, in first-seen order, in the native `grep` body
 * spelling: one file path, then one `Line N: <text>` row per match.
 * @param matches - the matches to group.
 * @returns one section per file.
 */
function groupMatches(matches: readonly GrepLine[]): string[] {
  const byFile = new Map<string, GrepLine[]>()
  for (const match of matches) {
    const group = byFile.get(match.path)
    if (group === undefined) byFile.set(match.path, [match])
    else group.push(match)
  }
  return [...byFile].map(
    ([path, group]) =>
      `${path}\n${group.map((match) => `Line ${match.lineNumber}: ${match.line}`).join('\n')}`,
  )
}

/**
 * Render the model-facing `grep` text: a found-count header, the matches grouped
 * by file, plus a footer when the node stopped at the cap.
 * @param value - the validated result.
 * @param limit - the cap this call requested, which is where the node stopped.
 * @param workspaceUri - the node's workspace association, when it reported one.
 * @returns the native-shaped match text.
 */
function formatGrepText(value: GrepValue, limit: number, workspaceUri: string | undefined): string {
  const count = value.matches.length
  const body =
    count === 0
      ? 'No matches found'
      : `Found ${count} ${count === 1 ? 'match' : 'matches'}\n\n${groupMatches(value.matches).join('\n\n')}`
  const footer = value.truncated
    ? `\n\n(Truncated at ${limit} matches; more matched. Narrow path, pattern, or include to see more.)`
    : ''
  return `${body}${footer}${workspaceNote(workspaceUri)}`
}

/**
 * Narrow a produced `glob` value back to the shape this tool renders.
 *
 * Render-time values arrive as opaque JSON, so every field is checked rather
 * than assumed; a value that is not a complete result declines to raw data
 * instead of inventing paths.
 * @param raw - the value handed to render or persisted as metadata.
 * @returns the validated value, or undefined.
 */
function narrowGlobValue(raw: JsonValue | undefined): GlobValue | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { root, paths, truncated, workspace, resource } = raw as Record<string, unknown>
  if (typeof root !== 'string' || root.length === 0 || typeof resource !== 'string') {
    return undefined
  }
  if (typeof truncated !== 'boolean') return undefined
  if (workspace !== undefined && (typeof workspace !== 'string' || !isWorkspaceName(workspace))) {
    return undefined
  }
  if (!Array.isArray(paths)) return undefined
  const entries: unknown[] = paths
  if (!entries.every((entry): entry is string => typeof entry === 'string')) return undefined
  return {
    root,
    paths: entries,
    truncated,
    ...(workspace === undefined ? {} : { workspace }),
    resource,
  }
}

/**
 * Narrow an opaque array of matched lines into the native `grep` elements.
 * @param raw - the array from a produced value or persisted metadata.
 * @returns the validated lines, or undefined when any element is not one.
 */
function narrowMatchList(raw: unknown): GrepLine[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: unknown[] = raw
  const validated: GrepLine[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const { path, lineNumber, line } = entry as Record<string, unknown>
    if (typeof path !== 'string' || path.length === 0) return undefined
    if (typeof lineNumber !== 'number' || !Number.isSafeInteger(lineNumber) || lineNumber < 1) {
      return undefined
    }
    if (typeof line !== 'string') return undefined
    validated.push({ path, lineNumber, line })
  }
  return validated
}

/**
 * Narrow a produced `grep` value back to the shape this tool renders.
 * @param raw - the value handed to render or persisted as metadata.
 * @returns the validated value, or undefined.
 */
function narrowGrepValue(raw: JsonValue | undefined): GrepValue | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { matches, truncated, workspace, resource } = raw as Record<string, unknown>
  if (typeof truncated !== 'boolean' || typeof resource !== 'string') return undefined
  if (workspace !== undefined && (typeof workspace !== 'string' || !isWorkspaceName(workspace))) {
    return undefined
  }
  const validated = narrowMatchList(matches)
  if (validated === undefined) return undefined
  return {
    matches: validated,
    truncated,
    ...(workspace === undefined ? {} : { workspace }),
    resource,
  }
}

/** The persisted metadata a `glob` card needs, or undefined when it is not one. */
function narrowPathMeta(
  meta: JsonValue | undefined,
): { paths: string[]; truncated: boolean } | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const { paths, truncated } = meta as Record<string, unknown>
  if (typeof truncated !== 'boolean' || !Array.isArray(paths)) return undefined
  const entries: unknown[] = paths
  if (!entries.every((entry): entry is string => typeof entry === 'string')) return undefined
  return { paths: entries, truncated }
}

/** The persisted metadata a `grep` card needs, or undefined when it is not one. */
function narrowMatchMeta(
  meta: JsonValue | undefined,
): { matches: GrepLine[]; truncated: boolean } | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const { matches, truncated } = meta as Record<string, unknown>
  if (typeof truncated !== 'boolean') return undefined
  const validated = narrowMatchList(matches)
  if (validated === undefined) return undefined
  return { matches: validated, truncated }
}

/**
 * Build the `glob` tool definition.
 * @param deps - registry and live links.
 */
export function createGlobTool(deps: SearchToolDeps): ToolDefinition {
  return defineTool({
    name: GLOB_TOOL_NAME,
    description:
      'Find paths matching a glob pattern on a remote node, under one concrete root, and return them in the node\'s order. path is required and must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path>, where <node> is a registered grimoire node and <workspace> is one reported by res://ws/<node>; the workspace address alone names its root. A wildcard in path is refused with scope_invalid — fanning out across nodes is res search\'s job. pattern is matched against the root-relative "/"-separated path, and a pattern with no "/" matches the basename at any depth. Returns at most limit paths; truncated means the node stopped at the cap. Nothing is searched on the local machine, and searching starts no workspace, LSP server, or MCP server.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description:
          'Glob over the "/"-separated path relative to the root (e.g. "**/*.ts", "src/**/*.test.js"). A pattern with no "/" matches the basename at any depth, so "*.ts" searches the whole tree.',
      },
      path: {
        type: 'string',
        required: true,
        description:
          "Required. res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path> on the target node, where the walk starts. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share. A bare workspace address names that workspace's root. A wildcard here fails with scope_invalid; nothing is searched on the local machine.",
      },
      limit: {
        type: 'number',
        description: `Maximum matches to return. Defaults to ${SEARCH_DEFAULT_LIMIT}; maximum ${SEARCH_MAX_LIMIT}. A larger value is refused rather than clamped.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: {
            type: 'string',
            required: true,
            description: 'Canonical absolute path on the node the walk started at.',
          },
          paths: {
            type: 'array',
            required: true,
            description: "Matched entry paths, absolute on the node, in the node's result order.",
            items: { type: 'string' },
          },
          truncated: {
            type: 'boolean',
            required: true,
            description: 'Whether the node stopped at the match cap, so more entries may match.',
          },
          workspace: {
            type: 'string',
            description:
              "Workspace the node associated with the root, when it named one. The paths stay the node's own absolute paths.",
          },
          resource: {
            type: 'string',
            required: true,
            description: 'The res://fs path this call addressed, exactly as written.',
          },
        },
      },
      render: (args, value) => {
        const result = narrowGlobValue(value)
        // A value that is not a glob result can only come from a hand-written
        // log; show it as data rather than inventing a path list.
        if (result === undefined) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        const plan = planSearch('glob', args)
        return [
          {
            type: 'text',
            text: formatGlobText(
              result,
              plan.maxResults,
              result.workspace === undefined
                ? undefined
                : formatWorkspacePath({ node: plan.node, name: result.workspace }),
            ),
          },
        ]
      },
      presentationMeta: (_args, value): JsonValue => {
        const result = narrowGlobValue(value)
        if (result === undefined) return {}
        return { paths: [...result.paths], truncated: result.truncated }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: GlobArguments, exec): Promise<GlobValue> {
      const plan = planSearch('glob', args)
      const node = resolveRemoteNode(deps, plan.node)
      const params: SearchGlobParams = {
        path: plan.path,
        pattern: args.pattern,
        max_results: plan.maxResults,
        ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
      }
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_SEARCH_GLOB, params, {
          deadlineMs: SEARCH_DEADLINE_MS,
          signal: exec.signal,
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        throw searchFailure(error, plan.node)
      }
      return globResult(answer, plan.node, args.path)
    },
    presentCall(args) {
      // The native search card: the pattern as the title, with the root this
      // call actually walks (the res address, since it is what the model wrote).
      return {
        card: 'generic',
        title: `Glob ${args.pattern} in ${args.path}`,
        kind: 'search',
        rawInput: args.pattern,
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = narrowPathMeta(result.meta)
      if (meta === undefined) return undefined
      // `total` is what this side knows: the node stopped at the cap, so the
      // complete count is unknown and never claimed.
      return {
        card: 'search',
        shape: 'paths',
        paths: [...meta.paths],
        truncated: meta.truncated,
        total: meta.paths.length,
      }
    },
  })
}

/**
 * Build the `grep` tool definition.
 * @param deps - registry and live links.
 */
export function createGrepTool(deps: SearchToolDeps): ToolDefinition {
  return defineTool({
    name: GREP_TOOL_NAME,
    description:
      'Search file contents with a regular expression on a remote node, under one concrete root (a file or a directory). path is required and must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path>, where <node> is a registered grimoire node and <workspace> is one reported by res://ws/<node>; the workspace address alone names its root. A wildcard in path is refused with scope_invalid — fanning out across nodes is res search\'s job. include is one glob filter over the root-relative "/"-separated paths, and ignore_case uses Unicode simple case folding. Returns at most limit matching lines with their 1-based line numbers, grouped by file; truncated means the node stopped at the cap. Nothing is read from the local machine, and searching starts no workspace, LSP server, or MCP server.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description: 'Regular expression matched against one line at a time.',
      },
      path: {
        type: 'string',
        required: true,
        description:
          "Required. res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path> naming the file or directory to search. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share. A bare workspace address names that workspace's root. A wildcard here fails with scope_invalid; nothing is searched on the local machine.",
      },
      include: {
        type: 'string',
        description:
          'One glob selecting which files to search, over the root-relative "/"-separated path (e.g. "**/*.ts", "*.{js,jsx}"). Not a list; negation is not supported.',
      },
      ignore_case: {
        type: 'boolean',
        description: 'Match using Unicode simple case folding. Defaults to false.',
      },
      limit: {
        type: 'number',
        description: `Maximum matching lines to return. Defaults to ${SEARCH_DEFAULT_LIMIT}; maximum ${SEARCH_MAX_LIMIT}. A larger value is refused rather than clamped.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matches: {
            type: 'array',
            required: true,
            description: "Matching lines in the node's order, each with its 1-based line number.",
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: {
                  type: 'string',
                  required: true,
                  description: 'Entry path, absolute on the node.',
                },
                lineNumber: {
                  type: 'integer',
                  required: true,
                  description: '1-based line number in the file.',
                },
                line: {
                  type: 'string',
                  required: true,
                  description: 'The matching line text, without its terminator.',
                },
              },
            },
          },
          truncated: {
            type: 'boolean',
            required: true,
            description: 'Whether the node stopped at the match cap, so more lines may match.',
          },
          workspace: {
            type: 'string',
            description:
              "Workspace the node associated with the root, when it named one. The paths stay the node's own absolute paths.",
          },
          resource: {
            type: 'string',
            required: true,
            description: 'The res://fs path this call addressed, exactly as written.',
          },
        },
      },
      render: (args, value) => {
        const result = narrowGrepValue(value)
        if (result === undefined) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        const plan = planSearch('grep', args)
        return [
          {
            type: 'text',
            text: formatGrepText(
              result,
              plan.maxResults,
              result.workspace === undefined
                ? undefined
                : formatWorkspacePath({ node: plan.node, name: result.workspace }),
            ),
          },
        ]
      },
      presentationMeta: (_args, value): JsonValue => {
        const result = narrowGrepValue(value)
        if (result === undefined) return {}
        return {
          matches: result.matches.map((match) => ({ ...match })),
          truncated: result.truncated,
        }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: GrepArguments, exec): Promise<GrepValue> {
      const plan = planSearch('grep', args)
      if (args.include !== undefined && args.include.trim().length === 0) {
        failSearch('bad_frame', 'include must be a non-empty glob when given')
      }
      const node = resolveRemoteNode(deps, plan.node)
      const params: SearchGrepParams = {
        path: plan.path,
        pattern: args.pattern,
        ...(args.include === undefined ? {} : { include: args.include }),
        ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
        max_results: plan.maxResults,
        ...(args.ignore_case === undefined ? {} : { ignore_case: args.ignore_case }),
      }
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_SEARCH_GREP, params, {
          deadlineMs: SEARCH_DEADLINE_MS,
          signal: exec.signal,
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        throw searchFailure(error, plan.node)
      }
      return grepResult(answer, plan.node, args.path)
    },
    presentCall(args) {
      const filter = args.include === undefined ? '' : ` (${args.include})`
      return {
        card: 'generic',
        title: `Grep ${args.pattern} in ${args.path}${filter}`,
        kind: 'search',
        rawInput: args.pattern,
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = narrowMatchMeta(result.meta)
      if (meta === undefined) return undefined
      // One pass, first-seen file order, mirroring the model-facing body's groups.
      const groups = new Map<string, { lineNumber: number; line: string }[]>()
      for (const match of meta.matches) {
        const lines = groups.get(match.path)
        const line = { lineNumber: match.lineNumber, line: match.line }
        if (lines === undefined) groups.set(match.path, [line])
        else lines.push(line)
      }
      return {
        card: 'search',
        shape: 'matches',
        files: [...groups].map(([path, matches]) => ({ path, matches })),
        truncated: meta.truncated,
        // `total` is what this side knows: the node stopped at the cap, so the
        // complete match count is unknown and never claimed.
        total: meta.matches.length,
      }
    },
  })
}
