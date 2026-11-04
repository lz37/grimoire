/**
 * The model-facing `lsp` tool, reduced to the one question this slice answers:
 * what the language servers currently say about one file.
 *
 * The call is a query, not an edit. `file_path` is a `res://fs` path exactly as
 * `read`/`write`/`edit` take it — `.../ws/<workspace>/<relative-path>` travels as
 * the request's `workspace` plus a relative path, `.../abs/<absolute-path>` as a
 * bare absolute path — so the node, never this side, decides which workspace
 * contains the file. An absolute path the node has not associated with a
 * workspace answers `ws_unknown`; this tool does not open or guess a workspace
 * on the way to diagnostics, because that would start servers the model never
 * asked for.
 *
 * One file may be analyzed by several language servers at once, so the answer is
 * grouped per server: `servers[]`, each entry carrying that server's diagnostics
 * and, when that server failed, a ProtocolError-shaped `error`. Partial success
 * is a success — one broken server never hides another server's findings and
 * never fails the call. A query names no server and no version: `wait_ms` (1 s)
 * is the only budget sent, and the node fans out to every server tracking the
 * path, starting lazily those the workspace declares. The RPC deadline is 60 s,
 * a separate outer bound. Pinning a server/version is the background receipt
 * path in `scheduler.ts`, not something the model asks for by hand.
 *
 * The node's diagnostic lists are the servers' `publishDiagnostics` payloads,
 * which are arbitrary JSON. This module projects each into one strict object —
 * an LSP range, a message, and the optional severity/code/source/tags — and
 * drops every field it does not understand. Diagnostics are untrusted data from
 * a language server; passing their unknown shape through would make the tool's
 * declared output a guess. A server error keeps its `code` and `message`, and
 * its `data` only when it is lossless JSON.
 *
 * Positions in the model-facing text are 1-based, the way an editor shows them.
 * The canonical value keeps the server's own 0-based `line`/`character`, because
 * that is what the LSP contract means and what a later tool will need.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import {
  assertNodeGrant,
  assertProcessGrant,
  grantRootsFor,
  processCapabilitiesFor,
} from '#src/grant'
import { parseFsPath } from '#src/tools/fs/path'
import { resolveRemoteNode, type RemoteNodeDeps } from '#src/tools/remote'
import {
  METHOD_LSP_DIAGNOSTICS,
  type LspDiagnosticsParams,
  type LspSync,
  formatWorkspacePath,
} from 'sigil'

/** Model-visible tool name; it has no native counterpart to replace. */
export const LSP_TOOL_NAME = 'lsp'

/**
 * Relative deadline for the whole `lsp.diagnostics` request.
 *
 * The node spends at most `wait_ms` inside that budget; the rest is transport
 * and the node's own bookkeeping, including a fan-out across servers. A wedged
 * node is bounded by this deadline instead of holding the model's call open.
 */
export const LSP_DIAGNOSTICS_DEADLINE_MS = 60_000

/** How long the node may wait for a publish before answering with what it has. */
export const LSP_DIAGNOSTICS_WAIT_MS = 1_000

/**
 * `data.reason` of a `gone` failure that means the exact document version a
 * background job waited for was already superseded.
 *
 * The frozen protocol table has no reason constant for this yet, and this side
 * must not edit the protocol crate or its generated module; like
 * `REASON_NOT_FOUND`, it is wire vocabulary compared literally against what a
 * node sent, not a second protocol definition.
 */
export const REASON_STALE_LSP_VERSION = 'stale_lsp_version'

/** One LSP position: zero-based line and character, as the server sent them. */
export interface LspPosition {
  readonly line: number
  readonly character: number
}

/** One LSP range, preserved as the server sent it. */
export interface LspRange {
  readonly start: LspPosition
  readonly end: LspPosition
}

/**
 * One projected diagnostic: every field this tool declares and nothing else.
 *
 * `severity` is the LSP `DiagnosticSeverity` (1 error, 2 warning, 3 information,
 * 4 hint) and `tags` the `DiagnosticTag` numbers. A value outside those shapes
 * is dropped rather than guessed at; `range` and `message` are required, so a
 * diagnostic without them is a malformed answer, not a partial one.
 */
export interface LspDiagnostic {
  readonly range: LspRange
  readonly message: string
  readonly severity?: 1 | 2 | 3 | 4
  readonly code?: string | number
  readonly source?: string
  readonly tags?: number[]
}

/** Why one language server could not answer, in the wire's own spelling. */
export interface LspServerError {
  /** Stable wire failure identifier, e.g. `lsp_unavailable`. */
  readonly code: string
  readonly message: string
  /** The node's structured error body, when it is lossless JSON. */
  readonly data?: JsonValue
}

/** One server's part of an answer: its findings, or why it produced none. */
export interface LspServerFindings {
  /** Server the node names, as its workspace config spells it. */
  readonly server: string
  readonly diagnostics: LspDiagnostic[]
  /** Present only when this server failed; the other servers still answered. */
  readonly error?: LspServerError
}

/**
 * The result value this tool declares, after projection.
 *
 * `resource` is the exact `res://fs` URI the model passed in, so it can copy it
 * straight back into another call; `workspace` is the full `res://ws` address of
 * the workspace the node associated. `version` is the one document version the
 * answer describes — a mutation hands every server the same new version — and
 * `servers` groups the findings by the server that published them.
 */
export interface LspDiagnosticsValue {
  readonly resource: string
  readonly workspace: string
  readonly version: number
  readonly servers: LspServerFindings[]
}

/** A narrowed wire answer, before the model-facing addresses are attached. */
export interface LspDiagnosticsAnswer {
  readonly workspace: string
  readonly path: string
  readonly version: number
  readonly servers: LspServerFindings[]
}

/** One `lsp.diagnostics` receipt: the server and version a write queued. */
export type LspSyncReceipt = LspSync

/** Whether a value is a usable LSP severity number. */
function isSeverity(value: unknown): value is 1 | 2 | 3 | 4 {
  return value === 1 || value === 2 || value === 3 || value === 4
}

/** Whether a value is a non-negative safe integer, the only count LSP uses. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Narrow one LSP position.
 * @param value - the server's `position` object.
 * @returns the position, or undefined when it is not two non-negative integers.
 */
function position(value: unknown): LspPosition | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { line, character } = value as Record<string, unknown>
  if (!isCount(line) || !isCount(character)) return undefined
  return { line, character }
}

/**
 * Narrow one LSP range.
 * @param value - the server's `range` object.
 * @returns the range, or undefined when either endpoint is unusable.
 */
function range(value: unknown): LspRange | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { start, end } = value as Record<string, unknown>
  const from = position(start)
  const to = position(end)
  return from === undefined || to === undefined ? undefined : { start: from, end: to }
}

/**
 * Project one server diagnostic into this tool's declared shape.
 *
 * Required fields are checked strictly: a diagnostic the model cannot locate or
 * read is an upstream fault, and reporting it as a partial success would hide a
 * broken server behind an empty-looking answer. Optional decorations are dropped
 * when they do not have their LSP type, because they do not change where the
 * problem is or what it says.
 *
 * @param value - one element of the server's `diagnostics` array.
 * @param index - its position, for the failure message.
 * @param node - node name, for the failure message.
 * @returns the projected diagnostic.
 * @throws HarnessError `upstream_error` when the element has no usable range or message.
 */
function projectDiagnostic(value: unknown, index: number, node: string): LspDiagnostic {
  function malformed(detail: string): never {
    fail(
      'upstream_error',
      `node ${node} answered lsp.diagnostics with ${detail} in diagnostic ${index}`,
    )
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    malformed('a non-object')
  }
  const {
    range: rawRange,
    message,
    severity,
    code,
    source,
    tags,
  } = value as Record<string, unknown>
  const diagnosticRange = range(rawRange)
  if (diagnosticRange === undefined) malformed('no usable range')
  if (typeof message !== 'string' || message.length === 0) malformed('no message')
  const projectedCode =
    typeof code === 'string' && code.length > 0 ? code : isCount(code) ? code : undefined
  const projectedTags =
    Array.isArray(tags) && tags.every((tag: unknown) => isCount(tag)) ? [...tags] : undefined
  return {
    range: diagnosticRange,
    message,
    ...(isSeverity(severity) ? { severity } : {}),
    ...(projectedCode === undefined ? {} : { code: projectedCode }),
    ...(typeof source === 'string' && source.length > 0 ? { source } : {}),
    ...(projectedTags === undefined ? {} : { tags: projectedTags }),
  }
}

/**
 * Project one server entry's failure, when it has one.
 *
 * A server that failed still occupies its place in the answer, with an empty
 * diagnostics list and a ProtocolError-shaped `error`; an omitted `error` is the
 * success case. `data` survives only when it round-trips through JSON, because
 * the value is declared as a JSON field and anything else would be invented.
 *
 * @param value - the entry's optional `error`.
 * @param index - the entry's position, for the failure message.
 * @param node - node name, for the failure message.
 * @returns the projected error, or undefined when the server succeeded.
 * @throws HarnessError `upstream_error` when the error object is malformed.
 */
function serverError(value: unknown, index: number, node: string): LspServerError | undefined {
  if (value === undefined) return undefined
  function malformed(detail: string): never {
    fail(
      'upstream_error',
      `node ${node} answered lsp.diagnostics with ${detail} in server error ${index}`,
    )
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    malformed('a non-object')
  }
  const { code, message, data } = value as Record<string, unknown>
  if (typeof code !== 'string' || code.length === 0) malformed('no code')
  if (typeof message !== 'string' || message.length === 0) malformed('no message')
  const snapshot = data === undefined ? undefined : snapshotJsonValue(data as JsonValue)
  if (data !== undefined && snapshot === undefined) malformed('non-JSON data')
  return {
    code,
    message,
    ...(snapshot === undefined ? {} : { data: snapshot }),
  }
}

/**
 * Narrow one server's part of an `lsp.diagnostics` answer.
 *
 * @param value - one entry of the wire's `servers` array.
 * @param index - its position, for the failure message.
 * @param node - node name, for the failure message.
 * @returns the server, its projected diagnostics, and its error when it failed.
 * @throws HarnessError `upstream_error` when the entry is not a server result.
 */
function serverGroup(value: unknown, index: number, node: string): LspServerFindings {
  function malformed(detail: string): never {
    fail(
      'upstream_error',
      `node ${node} answered lsp.diagnostics with ${detail} in server result ${index}`,
    )
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    malformed('a non-object')
  }
  const { server, diagnostics, error } = value as Record<string, unknown>
  if (typeof server !== 'string' || server.length === 0) malformed('no server')
  if (!Array.isArray(diagnostics)) malformed('no diagnostics array')
  const entries: unknown[] = diagnostics
  const failure = serverError(error, index, node)
  return {
    server,
    diagnostics: entries.map((item: unknown, at: number) => projectDiagnostic(item, at, node)),
    ...(failure === undefined ? {} : { error: failure }),
  }
}

/**
 * Narrow an opaque `lsp.diagnostics` result.
 *
 * The answer describes one document version and groups every server's part of
 * it. A server that failed keeps its place with `diagnostics: []` and an
 * `error`, so a partial success is still a success for the caller; only a
 * malformed envelope is an `upstream_error`.
 *
 * @param raw - the node's answer.
 * @param node - node name, for the failure message.
 * @returns the narrowed workspace name, canonical path, shared version, and per-server groups.
 * @throws HarnessError `upstream_error` when the answer is not a diagnostics result.
 */
export function diagnosticsResult(raw: unknown, node: string): LspDiagnosticsAnswer {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered lsp.diagnostics with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed('a non-object result')
  }
  const { workspace, path, version, servers } = raw as Record<string, unknown>
  if (typeof workspace !== 'string' || workspace.length === 0) malformed('no workspace')
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (!isCount(version)) malformed('an invalid version')
  if (!Array.isArray(servers)) malformed('no servers array')
  const groups: unknown[] = servers
  return {
    workspace,
    path,
    version,
    servers: groups.map((group: unknown, index: number) => serverGroup(group, index, node)),
  }
}

/**
 * Narrow the optional LSP receipts of a write/edit result.
 *
 * One mutation hands the same new document version to every server that tracks
 * the file, so the receipt is a list with one entry per server. An absent or
 * empty list means "nothing was queued", and a malformed entry is dropped rather
 * than failing the mutation: the file is already on disk, and reporting the
 * write as failed because a receipt was odd would be false.
 *
 * @param value - the optional `lsp` field of an `fs.write`/`fs.edit` result.
 * @returns one receipt per server, in the node's order.
 */
export function narrowLspReceipts(value: unknown): LspSyncReceipt[] {
  if (!Array.isArray(value)) return []
  const candidates: unknown[] = value
  const receipts: LspSyncReceipt[] = []
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const { server, version } = candidate as Record<string, unknown>
    if (typeof server !== 'string' || server.length === 0) continue
    if (!isCount(version)) continue
    receipts.push({ server, version })
  }
  return receipts
}

/** The LSP severity names, indexed by the protocol's 1-based numbering. */
const SEVERITY_NAMES = ['error', 'warning', 'information', 'hint'] as const

/** What one formatting pass did to the bytes a mutation wrote. */
export type LspFormatStatus = 'formatted' | 'unchanged' | 'failed'

/**
 * One formatting pass a write or edit reported.
 *
 * The node answers this only when the mutation asked for formatting *and* a
 * matching server advertised a formatter, so an absent report means no pass ran —
 * never that a pass silently did nothing.
 */
export interface LspFormatReport {
  /** Server that performed — or failed — the pass. */
  readonly server: string
  readonly status: LspFormatStatus
  /** Present only for a failed pass. */
  readonly error?: LspServerError
}

/**
 * Narrow the optional `format` field of a write/edit result.
 *
 * Like the receipts, a malformed report is dropped rather than failing the
 * mutation: the file is already on disk, and refusing the whole result because an
 * observation about it was odd would report a write that did happen as failed.
 *
 * @param value - the optional `format` field of an `fs.write`/`fs.edit` result.
 * @returns the report, or undefined when there was none or it was unusable.
 */
export function narrowLspFormat(value: unknown): LspFormatReport | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { server, status, error } = value as Record<string, unknown>
  if (typeof server !== 'string' || server.length === 0) return undefined
  if (status !== 'formatted' && status !== 'unchanged' && status !== 'failed') return undefined
  const failure = narrowServerError(error)
  return { server, status, ...(failure === undefined ? {} : { error: failure }) }
}

/**
 * Narrow one optional error object without throwing.
 *
 * The strict projection used for `lsp.diagnostics` answers a malformed server error
 * with `upstream_error`; here the mutation already succeeded, so the same value is
 * dropped instead.
 *
 * @param value - the optional `error` of a formatting report.
 * @returns the projected error, or undefined when there was none or it was malformed.
 */
function narrowServerError(value: unknown): LspServerError | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { code, message, data } = value as Record<string, unknown>
  if (typeof code !== 'string' || code.length === 0) return undefined
  if (typeof message !== 'string' || message.length === 0) return undefined
  const snapshot = data === undefined ? undefined : snapshotJsonValue(data as JsonValue)
  return { code, message, ...(snapshot === undefined ? {} : { data: snapshot }) }
}

/**
 * Render one formatting pass as one model-facing line.
 *
 * A failed pass says the file was written without formatting, because that is the
 * one fact the model must not misread: the write succeeded and its bytes are the
 * unformatted ones it sent.
 *
 * @param report - the pass the node reported.
 * @returns one sentence.
 */
export function formattingNotice(report: LspFormatReport): string {
  switch (report.status) {
    case 'formatted':
      return `Formatting: ${report.server} formatted this file before it was saved.`
    case 'unchanged':
      return `Formatting: ${report.server} left this file unchanged.`
    case 'failed': {
      const detail =
        report.error === undefined
          ? 'it did not say why'
          : `${report.error.code}: ${report.error.message}`
      return `Formatting: ${report.server} could not format this file (${detail}). The file was written as provided, without formatting.`
    }
  }
}

/**
 * Format one diagnostic for a human-readable list.
 * @param diagnostic - a projected diagnostic.
 * @returns one line, with 1-based positions.
 */
function formatDiagnostic(diagnostic: LspDiagnostic): string {
  const { start, end } = diagnostic.range
  const position = `${start.line + 1}:${start.character + 1}-${end.line + 1}:${end.character + 1}`
  const severity =
    diagnostic.severity === undefined ? 'diagnostic' : SEVERITY_NAMES[diagnostic.severity - 1]
  const code = diagnostic.code === undefined ? '' : ` [${String(diagnostic.code)}]`
  const source = diagnostic.source === undefined ? '' : ` (${diagnostic.source})`
  return `${severity} ${position}${code}: ${diagnostic.message}${source}`
}

/**
 * Format the diagnostic list body shared by the tool result and the background
 * notice.
 * @param diagnostics - projected diagnostics, in the server's order.
 * @returns `no diagnostics`, or a count line followed by one line per diagnostic.
 */
export function formatDiagnosticsBody(diagnostics: readonly LspDiagnostic[]): string {
  if (diagnostics.length === 0) return 'no diagnostics'
  const heading = `${diagnostics.length} diagnostic${diagnostics.length === 1 ? '' : 's'}`
  return `${heading}:\n${diagnostics.map((diagnostic) => `- ${formatDiagnostic(diagnostic)}`).join('\n')}`
}

/**
 * Format one server's block: its findings, or the failure that replaced them.
 * @param group - one projected server entry.
 * @returns one block, headed by the server name.
 */
function formatServerBlock(group: LspServerFindings): string {
  if (group.error !== undefined) {
    return `${group.server}: failed (${group.error.code}): ${group.error.message}`
  }
  return `${group.server}: ${formatDiagnosticsBody(group.diagnostics)}`
}

/**
 * Render the model-facing text for one completed query.
 *
 * The envelope mirrors the native file tools' `<path>/<type>/<content>` shape, so
 * a reader of the transcript sees a resource address it can copy straight back
 * into `lsp` or `read`, plus the workspace and shared document version, and then
 * one block per server. A failed server is reported in its own block instead of
 * failing the answer, because another server's findings are still valid.
 *
 * @param value - the projected result value.
 * @returns the model-facing text.
 */
export function formatDiagnosticsOutput(value: LspDiagnosticsValue): string {
  const body =
    value.servers.length === 0
      ? 'no language server reported for this file'
      : value.servers.map(formatServerBlock).join('\n')
  return [
    `<path>${value.resource}</path>`,
    '<type>diagnostics</type>',
    `<workspace>${value.workspace}</workspace>`,
    `<version>${value.version}</version>`,
    `<servers>${value.servers.length}</servers>`,
    '<content>',
    body,
    '</content>',
    '',
    '(positions above are 1-based; each diagnostic keeps the LSP 0-based line/character)',
  ].join('\n')
}

/** The address pair a background notice names: the file, and its workspace. */
export interface DiagnosticsTarget {
  /** Copyable `res://fs` address of the file. */
  readonly filePath: string
  /** Copyable `res://ws` address of the workspace, when the node named one. */
  readonly workspacePath?: string
}

/**
 * Name one file and the workspace it belongs to, in addresses the model can
 * copy.
 * @param target - the file address and optional workspace address.
 * @returns one clause for a notice.
 */
export function describeTarget(target: DiagnosticsTarget): string {
  return target.workspacePath === undefined
    ? target.filePath
    : `${target.filePath} (workspace ${target.workspacePath})`
}

/** The shape one projected diagnostic is declared with. */
const DIAGNOSTIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    range: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        start: {
          type: 'object',
          required: true,
          additionalProperties: false,
          properties: {
            line: {
              type: 'integer',
              required: true,
              description: 'Zero-based line, as LSP defines it.',
            },
            character: {
              type: 'integer',
              required: true,
              description: 'Zero-based character offset, as LSP defines it.',
            },
          },
        },
        end: {
          type: 'object',
          required: true,
          additionalProperties: false,
          properties: {
            line: { type: 'integer', required: true },
            character: { type: 'integer', required: true },
          },
        },
      },
    },
    message: { type: 'string', required: true },
    severity: {
      type: 'integer',
      enum: [1, 2, 3, 4],
      description: 'LSP DiagnosticSeverity: 1 error, 2 warning, 3 information, 4 hint.',
    },
    code: {
      oneOf: [{ type: 'string' }, { type: 'integer' }],
      description: 'The diagnostic code the server sent, unchanged.',
    },
    source: { type: 'string' },
    tags: {
      type: 'array',
      items: { type: 'integer' },
      description: 'LSP DiagnosticTag numbers (1 unnecessary, 2 deprecated).',
    },
  },
} as const

/**
 * Build the `lsp` tool definition.
 * @param deps - registry and live links; exactly what resolving a node needs.
 */
export function createLspTool(deps: RemoteNodeDeps): ToolDefinition {
  return defineTool({
    name: LSP_TOOL_NAME,
    description:
      'Ask the language servers on a remote node what they currently report about one file. file_path must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path>, where <node> is a registered grimoire node and <workspace> is one reported by res://ws/<node>. An absolute path must already belong to a workspace on that node; this tool does not open one. The answer groups findings per server, and one server failing does not fail the call. Only diagnostics is available in this release.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['diagnostics'],
        description: 'The only supported action: fetch the current diagnostics for file_path.',
      },
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> for an absolute path, or res://fs/<node>/ws/<workspace>/<relative-path> inside a workspace. Provide action before file_path.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          resource: {
            type: 'string',
            required: true,
            description: 'The exact res://fs URI this answer describes; copy it into another call.',
          },
          workspace: {
            type: 'string',
            required: true,
            description: 'Full res://ws address of the workspace the node associated.',
          },
          version: {
            type: 'integer',
            required: true,
            description: 'The one document version this answer describes, shared by every server.',
          },
          servers: {
            type: 'array',
            required: true,
            description:
              'One entry per language server that answered or failed; never collapsed to a single server.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                server: {
                  type: 'string',
                  required: true,
                  description: 'Language server, as the workspace config names it.',
                },
                diagnostics: {
                  type: 'array',
                  required: true,
                  description:
                    'Strict diagnostic objects; empty when this server failed. Unknown server fields are dropped.',
                  items: DIAGNOSTIC_SCHEMA,
                },
                error: {
                  type: 'object',
                  additionalProperties: false,
                  description:
                    'Present only when this server failed; another server may still have answered.',
                  properties: {
                    code: {
                      type: 'string',
                      required: true,
                      description: 'Stable wire failure identifier, e.g. lsp_unavailable.',
                    },
                    message: { type: 'string', required: true },
                    data: {
                      type: 'json',
                      description: "The node's structured error body, when it is lossless JSON.",
                    },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatDiagnosticsOutput(value) }],
      presentationMeta: (_args, value): JsonValue => ({
        resource: value.resource,
        workspace: value.workspace,
        version: value.version,
        servers: value.servers.map((group) => ({
          server: group.server,
          diagnostics: group.diagnostics.map((diagnostic) => ({
            range: {
              start: {
                line: diagnostic.range.start.line,
                character: diagnostic.range.start.character,
              },
              end: {
                line: diagnostic.range.end.line,
                character: diagnostic.range.end.character,
              },
            },
            message: diagnostic.message,
            ...(diagnostic.severity === undefined ? {} : { severity: diagnostic.severity }),
            ...(diagnostic.code === undefined ? {} : { code: diagnostic.code }),
            ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
            ...(diagnostic.tags === undefined ? {} : { tags: [...diagnostic.tags] }),
          })),
          ...(group.error === undefined
            ? {}
            : {
                error: {
                  code: group.error.code,
                  message: group.error.message,
                  ...(group.error.data === undefined ? {} : { data: group.error.data }),
                },
              }),
        })),
      }),
    },
    async execute(args, exec): Promise<LspDiagnosticsValue> {
      if (args.file_path.trim().length === 0) {
        fail('path_invalid', 'file_path must be a non-empty string')
      }
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `lsp ${parsed.detail}`)
      assertNodeGrant(exec.agent, deps.grants, parsed.target.node)
      assertProcessGrant(exec.agent, deps.grants, parsed.target.node, 'lsp')
      const grantRoots = grantRootsFor(exec.agent, deps.grants, parsed.target.node)
      const grantCapabilities = processCapabilitiesFor(exec.agent, deps.grants, parsed.target.node)
      const node = resolveRemoteNode(deps, parsed.target.node)
      // An explicit query pins nothing: the node fans out to every server
      // tracking the path and uses its newest version, starting lazily those the
      // workspace declares. A workspace-relative path travels as `workspace` +
      // relative `path`; an absolute path travels alone and the node associates
      // it.
      const params: LspDiagnosticsParams = {
        path: parsed.target.path,
        wait_ms: LSP_DIAGNOSTICS_WAIT_MS,
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
      }
      const answer = diagnosticsResult(
        await node.link.request(METHOD_LSP_DIAGNOSTICS, params, {
          deadlineMs: LSP_DIAGNOSTICS_DEADLINE_MS,
          signal: exec.signal,
          grantRoots,
          grantCapabilities,
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        }),
        node.name,
      )
      return {
        resource: args.file_path,
        workspace: formatWorkspacePath({ node: node.name, name: answer.workspace }),
        version: answer.version,
        servers: answer.servers,
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `LSP diagnostics for ${args.file_path}`,
        kind: 'other',
        locations: [{ path: args.file_path }],
      }
    },
  })
}
