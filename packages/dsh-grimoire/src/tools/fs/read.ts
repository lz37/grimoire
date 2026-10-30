/**
 * The model-facing `read`, redirected to a node.
 *
 * The tool keeps dsh's native `read` arguments (`file_path`, `offset`,
 * `limit`) and native result window (`path`, `offset`, `lines`, `totalLines`),
 * so the model needs no new vocabulary and every prompt, skill, and habit that
 * says "read the file" keeps working. The frozen `fs.read` result adds exactly
 * two fields in its own snake_case spelling — `version`, the opaque observation
 * token a later precondition compares, and `resolved_as`, whether the node read
 * a literal file or applied the selector — and both are carried through
 * untouched rather than renamed into something native-looking. Filesystem paths
 * must be `res://fs/<node>/abs/...` or
 * `res://fs/<node>/ws/<workspace>/<relative-path>`, the node must be registered
 * and online, and the answer arrives as one `fs.read` request/response. The
 * workspace form travels as the request's `workspace`, so the node resolves the
 * relative path inside the root it holds instead of this side guessing one.
 * `res://docs/...` is a separate kind: its Markdown was embedded at build time
 * and is windowed locally without a node, RPC, version, or observation.
 *
 * Nothing here can reach the local filesystem. A path outside `res://fs` and
 * `res://docs` fails `path_invalid` before any I/O, and an unknown, offline, or
 * silent node fails as unknown, offline, or timed out — never with a local
 * answer, because a quiet fallback to this machine is exactly the bug that
 * would make a remote tool dangerous.
 *
 * A trailing `:selector` travels as `selectorFallback` alongside the full
 * literal path: the node opens the literal path first and applies the selector
 * only when that path does not exist, so `notes:12` reads as itself. The
 * request's `offset`/`limit` are always the window the model asked for (defaults
 * 1 and 2000) — a selector never rewrites them, because the literal candidate is
 * a real file that must be read with the window its caller chose.
 *
 * A read is also the host's authoritative observation of the file. On success it
 * emits `fs/observed` with the version the node reported, and a node that looked
 * and found nothing emits `absent` — the only two outcomes that say anything
 * about presence. A denied root, a timeout, or a dead socket emits nothing:
 * recording those as absence would let a later write create a file the model
 * merely failed to reach, and recording them as presence would let it overwrite
 * one it never saw.
 */
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { documentAt, DOCUMENT_URIS, DOCS_ROOT, isDocsPath } from '#src/resources/docs/docs'
import { fail, isSigilError } from '#src/errors'
import { isAbsentPath } from '#src/tools/fs/errors'
import { parseFsReadPath } from '#src/tools/fs/path'
import { remoteTarget, resolveRemoteNode, type RemoteFsDeps } from '#src/tools/remote'
import { METHOD_FS_READ, type FsReadParams, type ReadResolution } from '#src/protocol.gen'
import { formatWorkspacePath, isWorkspaceName } from '#src/resources/res-path'

/** Model-visible tool name; it replaces the native `read` in every agent scope. */
export const READ_TOOL_NAME = 'read'

/** Lines returned when the model does not ask for a window. */
export const READ_DEFAULT_LIMIT = 2000

/** Largest window one call may request. */
export const READ_MAX_LIMIT = 2000

/** Largest selected output one call may return. */
export const READ_MAX_BYTES = 256 * 1024

/** Relative deadline for one `fs.read`, matching the documented read budget. */
export const READ_DEADLINE_MS = 30_000

/** Properties shared by filesystem and built-in-document read windows. */
const READ_WINDOW_PROPERTIES = {
  path: {
    type: 'string',
    required: true,
    description:
      'Native canonical path for a remote file, or the exact res://docs URI for a document.',
  },
  offset: {
    type: 'integer',
    required: true,
    description: '1-based number of the first returned line.',
  },
  lines: {
    type: 'array',
    required: true,
    description: 'The returned window, in file order, keeping file line numbers.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        number: { type: 'integer', required: true },
        text: { type: 'string', required: true },
      },
    },
  },
  totalLines: {
    type: 'integer',
    required: true,
    description: 'Lines in the file or document, not the number returned.',
  },
} as const

/** Exact document path constraint shared by the clean and overlap-guard branches. */
const READ_DOCS_PATH_PROPERTY = {
  type: 'string',
  enum: DOCUMENT_URIS,
  required: true,
  description: 'Exact built-in document URI; documents have no filesystem version or observation.',
} as const

/** Filesystem-only fields, shared by the valid fs branch and docs overlap guard. */
const READ_FILESYSTEM_PROPERTIES = {
  version: {
    type: 'string',
    required: true,
    description: 'Opaque observation token for the file, passed through untouched.',
  },
  resolved_as: {
    type: 'string',
    enum: ['literal', 'lines'],
    required: true,
    description:
      'literal when a file had the whole path as its name; lines when the trailing :selector was applied.',
  },
  workspace: {
    type: 'string',
    description:
      'Workspace the node associated with this path, when it named one. path stays the native path the node resolved.',
  },
} as const

/** One `read` call, already validated by the parameter schema. */
interface ReadArguments {
  readonly file_path: string
  readonly offset?: number
  readonly limit?: number
}

interface ReadWindowPlan {
  /** 1-based first line: the model's own bound, never the selector's. */
  readonly offset: number
  /** Line count: the model's own bound or the default, never the selector's. */
  readonly limit: number
}

/** Where one filesystem call reads, once the path and window are resolved. */
interface FsReadPlan extends ReadWindowPlan {
  readonly kind: 'fs'
  readonly node: string
  /** Workspace the path is relative to, or undefined for an absolute path. */
  readonly workspace: string | undefined
  /** Literal path, with the selector kept separately: absolute, or workspace-relative. */
  readonly path: string
  readonly selector: string | undefined
}

/** One exact address in the built-in documentation namespace. */
interface DocsReadPlan extends ReadWindowPlan {
  readonly kind: 'docs'
  readonly path: string
}

type ReadPlan = FsReadPlan | DocsReadPlan

/** One numbered line of the result, as the model sees it. */
interface ReadLine {
  readonly number: number
  readonly text: string
}

/** The native-shaped window this tool renders, caps, and presents. */
interface ReadWindow {
  readonly path: string
  readonly offset: number
  readonly lines: ReadLine[]
  readonly totalLines: number
  /**
   * Workspace the node associated with this path, when it named one. It is the
   * wire's own field, carried for the association the presentation shows; it
   * never replaces `path`, which stays the native path the node resolved.
   */
  readonly workspace?: string
}

/**
 * The result value this tool declares: the window plus the frozen `fs.read`
 * outcome fields, in the contract's own spelling. `version` is opaque — it is
 * carried for the preconditions a later `write`/`edit` will send, never parsed.
 */
interface ReadValue extends ReadWindow {
  readonly version: string
  readonly resolved_as: ReadResolution
}

/** A built-in document has no filesystem version or selector resolution. */
type DocsReadValue = ReadWindow
type ReadResultValue = ReadValue | DocsReadValue

/**
 * Validate one positive window bound the schema cannot express.
 * @param name - parameter name, used in the message.
 * @param value - the model-supplied number.
 * @returns the value when it is a positive safe integer with the documented cap.
 */
function windowBound(name: 'offset' | 'limit', value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('bad_frame', `${name} must be a positive integer, not ${String(value)}`)
  }
  if (name === 'limit' && value > READ_MAX_LIMIT) {
    fail('bad_frame', `limit must be less than or equal to ${READ_MAX_LIMIT}`)
  }
  return value
}

/**
 * Resolve one call's node, literal path, selector, and requested window.
 *
 * The window is exactly what the model asked for — its own `offset`/`limit`, or
 * this tool's defaults — and the selector never changes it. A trailing
 * `:selector` is only a SECOND CANDIDATE for the node: the literal path is read
 * first, with this window, and the selector applies only when that path does not
 * exist. Deriving the window from the suffix would let a real file named
 * `notes.txt:2-3` be read through its own name's suffix instead of its
 * contents.
 *
 * @param args - schema-validated call arguments.
 * @returns the resolved plan.
 * @throws HarnessError `path_invalid` or `bad_frame` when the call cannot be addressed.
 */
function planRead(args: ReadArguments): ReadPlan {
  if (args.file_path.trim().length === 0)
    fail('path_invalid', 'file_path must be a non-empty string')
  if (isDocsPath(args.file_path)) {
    return {
      kind: 'docs',
      path: args.file_path,
      offset: args.offset === undefined ? 1 : windowBound('offset', args.offset),
      limit: args.limit === undefined ? READ_DEFAULT_LIMIT : windowBound('limit', args.limit),
    }
  }
  const parsed = parseFsReadPath(args.file_path)
  if (!parsed.ok) fail('path_invalid', `read ${parsed.detail}`)
  return {
    kind: 'fs',
    node: parsed.target.node,
    workspace: parsed.target.workspace,
    path: parsed.target.path,
    selector: parsed.target.selector,
    offset: args.offset === undefined ? 1 : windowBound('offset', args.offset),
    limit: args.limit === undefined ? READ_DEFAULT_LIMIT : windowBound('limit', args.limit),
  }
}

/** Read one embedded Markdown document into the native line-window shape. */
function readDocument(plan: DocsReadPlan): DocsReadValue {
  const source = documentAt(plan.path)
  if (source === undefined) {
    fail(
      'path_invalid',
      `unknown built-in document ${JSON.stringify(plan.path)}; read ${DOCS_ROOT} for available documents`,
    )
  }
  const allLines = source.split(/\r?\n/u)
  if (allLines.at(-1) === '') allLines.pop()
  const lines = allLines
    .slice(plan.offset - 1, plan.offset - 1 + plan.limit)
    .map((text, index) => ({ number: plan.offset + index, text }))
  return capWindow(
    { path: plan.path, offset: plan.offset, lines, totalLines: allLines.length },
    plan.limit,
  )
}

/**
 * Narrow an opaque node result to the value this tool declares.
 *
 * The node owns the window it actually produced — a selector or the byte cap can
 * shrink it — so its `offset`, `totalLines`, and line numbers are read straight
 * through. Only shape is checked here: a malformed answer is an upstream fault,
 * not something to render as a half-valid window.
 *
 * @param raw - the node's `fs.read` result.
 * @param node - node name, for the failure message.
 * @returns the validated value.
 * @throws HarnessError `upstream_error` when the answer is not a read result.
 */
function readResult(raw: unknown, node: string): ReadValue {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered fs.read with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    malformed('a non-object result')
  const {
    path,
    offset,
    lines,
    totalLines,
    version,
    resolved_as: resolvedAs,
    workspace,
  } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1) {
    malformed('an invalid offset')
  }
  if (typeof totalLines !== 'number' || !Number.isSafeInteger(totalLines) || totalLines < 0) {
    malformed('an invalid totalLines')
  }
  if (typeof version !== 'string' || version.length === 0) malformed('no version')
  if (resolvedAs !== 'literal' && resolvedAs !== 'lines') malformed('an invalid resolved_as')
  if (workspace !== undefined && (typeof workspace !== 'string' || workspace.length === 0)) {
    malformed('an invalid workspace')
  }
  if (!Array.isArray(lines)) malformed('no lines array')
  const entries: unknown[] = lines
  const validated: ReadLine[] = []
  for (const line of entries) {
    if (typeof line !== 'object' || line === null || Array.isArray(line))
      malformed('a malformed line')
    const { number, text } = line as Record<string, unknown>
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
      malformed('a line without a 1-based number')
    }
    if (typeof text !== 'string') malformed('a line without text')
    validated.push({ number, text })
  }
  return {
    path,
    offset,
    lines: validated,
    totalLines,
    version,
    resolved_as: resolvedAs,
    ...(workspace === undefined ? {} : { workspace }),
  }
}

/**
 * Apply this side's window and byte caps to the node's answer.
 *
 * The node enforces the same caps, so this only ever guards against a node that
 * does not: it can shrink a window, never grow one, and an empty result stays
 * empty instead of inventing a line.
 *
 * @param value - the validated node answer.
 * @param limit - the largest line count this call may return.
 * @returns the capped value.
 */
function capWindow<Value extends ReadWindow>(value: Value, limit: number): Value {
  const kept: ReadLine[] = []
  let bytes = 0
  for (const line of value.lines) {
    if (kept.length >= limit) break
    // The same per-line accounting the footer's classification relies on: the
    // UTF-8 bytes of the text plus the newline that joins it to the next line.
    const size = Buffer.byteLength(line.text, 'utf8') + 1
    if (bytes + size > READ_MAX_BYTES) break
    bytes += size
    kept.push(line)
  }
  return kept.length === value.lines.length ? value : { ...value, lines: kept }
}

/** One window plus the reason it stops where it does. */
interface ReadFrame {
  readonly window: ReadWindow
  /** Whether the 256 KiB selected-output budget, not the caller's window, ended this read. */
  readonly truncatedByBytes: boolean
}

/**
 * Classify why a returned window stops short of its file.
 *
 * Line counts alone cannot answer this, and assuming they can is what produced a
 * false "Output capped" footer for a selector window: a short window is short
 * because the caller asked for fewer lines, because the node's selector chose a
 * range, or because the 256 KiB budget bit — and `limit` and `totalLines` do not
 * separate those. The frozen `resolved_as` field is the only witness of which
 * pass produced the window, and it is enough to finish the classification:
 *
 * - a literal read that comes back short while the file continues has no other
 *   possible cause — the node serves `limit` lines unless the byte budget, which
 *   `capWindow` enforces with the identical accounting, stops it;
 * - a selector window (`resolved_as: 'lines'`) is the node's own choice of range,
 *   so this side does not claim its length as a cap it applied;
 * - an empty window that is not the end of the file can only be the byte budget
 *   (not even one selected line fit);
 * - a full `limit` or the end of the file needs no cap claim at all.
 *
 * @param value - the capped result value.
 * @param limit - the largest line count this call asked for.
 * @returns the window and the cap verdict.
 */
function frameOf(value: ReadResultValue, limit: number): ReadFrame {
  const window: ReadWindow = {
    path: value.path,
    offset: value.offset,
    lines: value.lines,
    totalLines: value.totalLines,
    ...(value.workspace === undefined ? {} : { workspace: value.workspace }),
  }
  const endLine = value.lines.at(-1)?.number ?? Math.max(0, value.offset - 1)
  if (endLine >= value.totalLines) return { window, truncatedByBytes: false }
  const truncatedByBytes =
    value.lines.length === 0 ||
    (!('resolved_as' in value) || value.resolved_as === 'literal'
      ? value.lines.length < limit
      : false)
  return { window, truncatedByBytes }
}

/** Return a copyable workspace address only for the filesystem branch. */
function associatedWorkspace(plan: ReadPlan, workspace: string | undefined): string | undefined {
  if (plan.kind !== 'fs' || workspace === undefined) return undefined
  return formatWorkspacePath({ node: plan.node, name: workspace })
}

/**
 * The association note a read appends when the node named a workspace.
 *
 * The envelope above it is the native read format, so the association cannot
 * live inside it without pretending to be file content; it follows as a note
 * that names the copyable `res://ws` address. The second line states what the
 * read did NOT do, because "read a file" and "start a language server" are
 * different events and this tool only ever does the first.
 *
 * @param uri - the workspace's `res://ws` address, or undefined when none applied.
 * @returns the note, or an empty string.
 */
function workspaceNote(uri: string | undefined): string {
  if (uri === undefined) return ''
  return `\n\nworkspace: ${uri}\n(reading a file starts no LSP server; the workspace reports its own service state)`
}

/**
 * Render the model-facing text, byte-for-byte in the native `read` format.
 * @param frame - the window and why it stops where it does.
 * @param workspaceUri - the node's workspace association, when it reported one.
 * @returns the `<path>/<type>/<content>` envelope, plus the association note when any.
 */
function formatReadOutput(frame: ReadFrame, workspaceUri: string | undefined): string {
  const { window: value, truncatedByBytes } = frame
  const endLine = value.lines.at(-1)?.number ?? Math.max(0, value.offset - 1)
  let footer: string
  if (truncatedByBytes) {
    footer = `(Output capped. Showing lines ${value.offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
  } else if (endLine < value.totalLines) {
    footer = `(Showing lines ${value.offset}-${endLine} of ${value.totalLines}. Use offset=${endLine + 1} to continue.)`
  } else {
    footer = `(End of file - total ${value.totalLines} lines)`
  }
  const body =
    value.lines.length > 0
      ? `${value.lines.map((line) => `${line.number}: ${line.text}`).join('\n')}\n\n${footer}`
      : footer
  return `<path>${value.path}</path>\n<type>file</type>\n<content>\n${body}\n</content>${workspaceNote(workspaceUri)}`
}

/**
 * Narrow the persisted presentation metadata back into a read window.
 *
 * Replayed logs carry values this process did not write, so the same semantic
 * checks the native read card makes apply: a window that misnumbers or
 * overcounts lines declines to the generic card instead of rendering it.
 *
 * @param meta - opaque result metadata.
 * @returns the validated window, or undefined for absent, malformed, or impossible data.
 */
function narrowWindow(meta: JsonValue | undefined): ReadWindow | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const { path, offset, lines, totalLines, workspace } = meta as Record<string, unknown>
  if (typeof path !== 'string' || typeof offset !== 'number' || typeof totalLines !== 'number') {
    return undefined
  }
  if (!Number.isSafeInteger(offset) || offset < 1) return undefined
  if (!Number.isSafeInteger(totalLines) || totalLines < 0) return undefined
  if (workspace !== undefined && typeof workspace !== 'string') return undefined
  if (!Array.isArray(lines)) return undefined
  const entries: unknown[] = lines
  const validated: ReadLine[] = []
  let previous = offset - 1
  for (const line of entries) {
    if (typeof line !== 'object' || line === null || Array.isArray(line)) return undefined
    const { number, text } = line as Record<string, unknown>
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return undefined
    if (typeof text !== 'string') return undefined
    if (number <= previous || number > totalLines) return undefined
    previous = number
    validated.push({ number, text })
  }
  return {
    path,
    offset,
    lines: validated,
    totalLines,
    ...(workspace === undefined ? {} : { workspace }),
  }
}

/**
 * Narrow one produced value back to the frozen result this tool declares.
 *
 * Render-time values arrive as opaque JSON, and a replayed value may predate a
 * field, so every part is checked rather than assumed; a value that is not a
 * complete read result declines to raw data instead of inventing a window.
 *
 * @param raw - the value handed to render.
 * @returns the validated value, or undefined when it is not one.
 */
function narrowValue(raw: JsonValue, kind: ReadPlan['kind']): ReadResultValue | undefined {
  const window = narrowWindow(raw)
  if (window === undefined) return undefined
  const { version, resolved_as: resolvedAs } = raw as Record<string, unknown>
  if (kind === 'docs') {
    if (window.workspace !== undefined || version !== undefined || resolvedAs !== undefined) {
      return undefined
    }
    return window
  }
  // The wire field is a workspace name; metadata carries an address, so a
  // replayed value whose workspace is not a name is not a read result.
  if (window.workspace !== undefined && !isWorkspaceName(window.workspace)) return undefined
  if (typeof version !== 'string' || version.length === 0) return undefined
  if (resolvedAs !== 'literal' && resolvedAs !== 'lines') return undefined
  return { ...window, version, resolved_as: resolvedAs }
}

/**
 * Build the `read` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createReadTool(deps: RemoteFsDeps): ToolDefinition {
  return defineTool({
    name: READ_TOOL_NAME,
    description:
      'Read a UTF-8 text file on a remote node or an embedded usage document and return line-numbered content. file_path must be res://fs/<node>/abs/<absolute-path>, res://fs/<node>/ws/<workspace>/<relative-path>, or res://docs/<document>; read res://docs for the document index. Filesystem selectors (:120-180, :50+150, :50, :50-, :-60, :raw) apply only when no file has that literal name. Use offset and limit to page through large files. Documents need no online node and create no filesystem observation; remote reads never fall back to the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path> for a remote file; res://docs/<document> for an embedded usage document. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share.',
      },
      offset: {
        type: 'number',
        description: '1-based first line to return. Defaults to 1.',
      },
      limit: {
        type: 'number',
        description: `Maximum number of lines to return. Defaults to ${READ_DEFAULT_LIMIT}, which is also the maximum.`,
      },
    },
    output: {
      schema: {
        // The schema subset has no `not`. The third branch deliberately overlaps
        // docs values carrying complete fs metadata, so exact-one validation rejects
        // them; docs values carrying only part of that metadata match no branch.
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...READ_WINDOW_PROPERTIES,
              ...READ_FILESYSTEM_PROPERTIES,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...READ_WINDOW_PROPERTIES,
              path: READ_DOCS_PATH_PROPERTY,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            description: 'Overlap guard: docs with fs metadata must not match only the fs branch.',
            properties: {
              ...READ_WINDOW_PROPERTIES,
              path: READ_DOCS_PATH_PROPERTY,
              ...READ_FILESYSTEM_PROPERTIES,
            },
          },
        ],
      },
      render: (args, value) => {
        const plan = planRead(args)
        const read = narrowValue(value, plan.kind)
        // A value that is not a read result can only come from a hand-written
        // log; show it as data rather than inventing line numbers.
        if (read === undefined) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        return [
          {
            type: 'text',
            text: formatReadOutput(
              frameOf(read, plan.limit),
              associatedWorkspace(plan, read.workspace),
            ),
          },
        ]
      },
      presentationMeta: (args, value): JsonValue => {
        const window = narrowWindow(value)
        if (window === undefined) return {}
        // The card keeps the native path and adds the workspace address the node
        // reported, so a replayed read shows the same association the live one did.
        const workspace = associatedWorkspace(planRead(args), window.workspace)
        return {
          path: window.path,
          offset: window.offset,
          lines: window.lines.map((line) => ({ ...line })),
          totalLines: window.totalLines,
          ...(workspace === undefined ? {} : { workspace }),
        }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<ReadResultValue> {
      const plan = planRead(args)
      if (plan.kind === 'docs') return readDocument(plan)
      const node = resolveRemoteNode(deps, plan.node)
      // Identity is the form plus the literal path, never the selector: a selector
      // is a second candidate for the node, not a second file, and a
      // workspace-relative path is not the absolute path it may resolve to.
      const target = remoteTarget(node, plan)
      const params: FsReadParams = {
        path: plan.path,
        ...(plan.selector === undefined ? {} : { selectorFallback: plan.selector }),
        offset: plan.offset,
        limit: plan.limit,
        ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
      }
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_FS_READ, params, {
          deadlineMs: READ_DEADLINE_MS,
          signal: exec.signal,
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        if (isSigilError(error)) {
          // The one negative observation worth recording: the node looked and said the
          // path is not there, which is what authorizes a guarded create. A denial, a
          // timeout, or a dead socket says nothing about presence and is not recorded.
          if (isAbsentPath(error)) {
            deps.ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
          }
          fail(error.code, `${plan.node}: ${error.message}`)
        }
        throw error
      }
      const value = capWindow(readResult(answer, plan.node), plan.limit)
      // A read is the authoritative positive observation: the version it returned is
      // the one a later guarded write or edit compares against.
      deps.ctx.emit(
        'fs/observed',
        target,
        { kind: 'present', version: FsVersion(value.version) },
        exec,
      )
      return value
    },
    presentCall(args) {
      // Same pending card the native read builds from its own arguments: the
      // path plus the requested line window, before any content exists.
      const { file_path: filePath, offset, limit } = args
      const window =
        limit !== undefined && limit > 0
          ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
          : offset !== undefined
            ? ` (from line ${offset})`
            : ''
      return {
        card: 'generic',
        title: `Read ${filePath}${window}`,
        kind: 'read',
        locations: [{ path: filePath, line: offset ?? 1 }],
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const window = narrowWindow(result.meta)
      if (window === undefined) return undefined
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (text === undefined) return undefined
      // The envelope is followed by the association note when the node named a
      // workspace; the body is everything between the `<content>` tags either way.
      const body =
        /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>(?:\n\n[\s\S]*)?$/u.exec(
          text,
        )?.[1]
      if (body === undefined) return undefined
      return {
        card: 'read',
        path: window.path,
        offset: window.offset,
        lines: window.lines.map((line) => ({ ...line })),
        totalLines: window.totalLines,
        content: [{ type: 'text', text: `${body}${workspaceNote(window.workspace)}` }],
      }
    },
  })
}
