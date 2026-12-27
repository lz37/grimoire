import { METHOD_LSP_DIAGNOSTICS } from 'sigil'

import type { LspDiagnostic, LspDiagnosticLevel } from '#arcanist/tools/advisory'

/** The request options one pinned mutation-diagnostics query carries. */
export interface LspDiagnosticsRequestOptions {
  readonly deadlineMs: number
  readonly signal: AbortSignal
  readonly agent: string
}

/**
 * The one-request link capability a pinned diagnostics query needs.
 *
 * A real Sigil link satisfies this structurally; keeping the face narrow lets
 * the core own the request shape while the host owns connections.
 */
export interface LspDiagnosticsLink {
  request<Result = unknown>(
    method: string,
    params: unknown,
    options: LspDiagnosticsRequestOptions,
  ): Promise<Result>
}

/** One server's exact document version a mutation queued. */
export interface PinnedDiagnosticsQuery {
  readonly workspace: string
  readonly path: string
  readonly server: string
  readonly version: number
  /** Remaining collection budget in milliseconds; the node clamps it. */
  readonly waitMs: number
  readonly deadlineMs: number
  readonly signal: AbortSignal
  readonly agentId: string
}

/** The trusted diagnostics one server published for the asked version. */
export interface PinnedDiagnosticsAnswer {
  /** Canonical node path the answer describes; used for dedupe identity. */
  readonly path: string
  readonly diagnostics: readonly LspDiagnostic[]
}

/** A record view of a wire value, for the fields an advisory reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** One LSP position, as the server published it. */
function positionOf(
  value: unknown,
): { readonly line: number; readonly character: number } | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const line = record['line']
  const character = record['character']
  if (typeof line !== 'number' || typeof character !== 'number') return undefined
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character)) return undefined
  return { line, character }
}

/**
 * The four severity names this advice carries, from the server's number.
 *
 * An absent severity is an error — that is what the protocol tells a client to
 * assume when the field is missing — and a number outside the declared range is
 * not a severity at all, so the diagnostic is left out rather than relabelled.
 */
function levelOf(severity: unknown): LspDiagnosticLevel | undefined {
  if (severity === undefined || severity === 1) return 'error'
  if (severity === 2) return 'warning'
  if (severity === 3) return 'information'
  if (severity === 4) return 'hint'
  return undefined
}

/**
 * One published diagnostic, narrowed to the fields an advisory promises.
 *
 * A value this reading cannot trust is dropped rather than carried half-filled:
 * the advisory names a range, a severity, and a message, and inventing any of
 * them would put a position in front of the model that no server produced.
 */
function diagnosticOf(value: unknown): LspDiagnostic | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const published = record['severity']
  const level = levelOf(published)
  const message = record['message']
  const start = positionOf(recordOf(record['range'])?.['start'])
  const end = positionOf(recordOf(record['range'])?.['end'])
  if (level === undefined || typeof message !== 'string') return undefined
  if (start === undefined || end === undefined) return undefined
  const code = record['code']
  const source = record['source']
  return {
    severity: typeof published === 'number' ? published : 1,
    level,
    // The LSP range is exactly these two ends, so the copy loses nothing the
    // server published and gains nothing this side invented.
    range: { start, end },
    message,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(typeof source === 'string' ? { source } : {}),
  }
}

interface Published {
  readonly path: string
  readonly diagnostics: readonly unknown[]
}

/** The named server's facts and their canonical document identity. */
function answerOf(raw: unknown, server: string, version: number): Published | undefined {
  const record = recordOf(raw)
  const path = record?.['path']
  if (record === undefined || typeof path !== 'string') return undefined
  // The result names the version every entry describes. A different one is a
  // server that already moved past this mutation, so its list belongs to another
  // write and must not ride this one's result.
  if (record['version'] !== version) return undefined
  const servers = record['servers']
  if (!Array.isArray(servers)) return undefined
  for (const entry of servers) {
    const answer = recordOf(entry)
    if (answer === undefined || answer['server'] !== server) continue
    // One failed server leaves the others intact, and for this one the only
    // honest advice is none: it was not running, refused the file, or failed.
    if (answer['error'] !== undefined) return undefined
    const diagnostics = answer['diagnostics']
    return Array.isArray(diagnostics) ? { path, diagnostics } : undefined
  }
  return undefined
}

/**
 * Ask one server about the exact document version a mutation queued.
 *
 * A `write` or `edit` that resolved to a workspace already told us, in its own
 * answer, which language servers received the new document and at which
 * version. This query keeps that exact workspace and workspace-relative path,
 * and reads only the named server's answer for the same version. A server that
 * failed, a stale version, or a malformed answer yields no snapshot, never a
 * different write's diagnostics.
 * @param link - the connection the host resolved for the mutation's node identity.
 * @param query - the mutation's workspace, document, server, version and budget.
 * @returns the server's trusted diagnostics for that version, or `undefined`.
 */
export async function requestPinnedDiagnostics(
  link: LspDiagnosticsLink,
  query: PinnedDiagnosticsQuery,
): Promise<PinnedDiagnosticsAnswer | undefined> {
  const raw = await link.request(
    METHOD_LSP_DIAGNOSTICS,
    {
      // Keep the exact workspace that produced the receipts. The relative
      // path is required beside it and cannot fall through to deepest-root
      // attribution when another workspace nests below this one.
      workspace: query.workspace,
      path: query.path,
      server: query.server,
      // The version is the mutation's own receipt: asking for a later one
      // would describe a document this write did not produce.
      version: query.version,
      // One server's wait inside the budget that is left; the node clamps it.
      wait_ms: query.waitMs,
    },
    {
      deadlineMs: query.deadlineMs,
      signal: query.signal,
      agent: query.agentId,
    },
  )
  const published = answerOf(raw, query.server, query.version)
  if (published === undefined) return undefined
  const diagnostics: LspDiagnostic[] = []
  for (const item of published.diagnostics) {
    const diagnostic = diagnosticOf(item)
    if (diagnostic !== undefined) diagnostics.push(diagnostic)
  }
  return { path: published.path, diagnostics }
}
