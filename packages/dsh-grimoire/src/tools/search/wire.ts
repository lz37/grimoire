/** Shared validation for the frozen search.glob/search.grep wire results. */
import { SigilError } from '#src/errors'
import {
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  type EntryKind,
  type SearchGlobResult,
  type SearchGrepResult,
} from '#src/protocol.gen'
import { isWorkspaceName } from '#src/resources/res-path'

/** `data.reason` attached when a node answer is not the declared result shape. */
export const REASON_INVALID_RESULT = 'invalid_result'

function malformed(method: string, node: string, detail: string): never {
  throw new SigilError('upstream_error', `node ${node} answered ${method} with ${detail}`, {
    data: { reason: REASON_INVALID_RESULT },
  })
}

interface SearchResultRecord {
  readonly path: string
  readonly truncated: boolean
  readonly workspace?: string
  readonly matches: unknown[]
}

function resultRecord(raw: unknown, method: string, node: string): SearchResultRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed(method, node, 'a non-object result')
  }
  const path = 'path' in raw ? raw.path : undefined
  const truncated = 'truncated' in raw ? raw.truncated : undefined
  const workspace = 'workspace' in raw ? raw.workspace : undefined
  const matches = 'matches' in raw ? raw.matches : undefined
  if (typeof path !== 'string' || path.length === 0) malformed(method, node, 'no path')
  if (typeof truncated !== 'boolean') malformed(method, node, 'no truncated flag')
  if (workspace !== undefined && (typeof workspace !== 'string' || !isWorkspaceName(workspace))) {
    malformed(method, node, 'an invalid workspace')
  }
  if (!Array.isArray(matches)) malformed(method, node, 'no matches array')
  return {
    path,
    truncated,
    ...(workspace === undefined ? {} : { workspace }),
    matches,
  }
}

function isEntryKind(value: unknown): value is EntryKind {
  return value === 'file' || value === 'directory' || value === 'other'
}

/** Narrow one opaque `search.glob` answer without changing its wire fields. */
export function validateGlobResult(raw: unknown, node: string): SearchGlobResult {
  const record = resultRecord(raw, METHOD_SEARCH_GLOB, node)
  const matches = record.matches.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed(METHOD_SEARCH_GLOB, node, 'a malformed match')
    }
    const path = 'path' in entry ? entry.path : undefined
    const kind = 'kind' in entry ? entry.kind : undefined
    if (typeof path !== 'string' || path.length === 0) {
      malformed(METHOD_SEARCH_GLOB, node, 'a match without a path')
    }
    if (!isEntryKind(kind)) malformed(METHOD_SEARCH_GLOB, node, 'a match without a kind')
    return { path, kind }
  })
  return { ...record, matches }
}

/** Narrow one opaque `search.grep` answer without changing its wire fields. */
export function validateGrepResult(raw: unknown, node: string): SearchGrepResult {
  const record = resultRecord(raw, METHOD_SEARCH_GREP, node)
  const matches = record.matches.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed(METHOD_SEARCH_GREP, node, 'a malformed match')
    }
    const path = 'path' in entry ? entry.path : undefined
    const line = 'line' in entry ? entry.line : undefined
    const text = 'text' in entry ? entry.text : undefined
    if (typeof path !== 'string' || path.length === 0) {
      malformed(METHOD_SEARCH_GREP, node, 'a match without a path')
    }
    if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) {
      malformed(METHOD_SEARCH_GREP, node, 'a match without a 1-based line')
    }
    if (typeof text !== 'string') malformed(METHOD_SEARCH_GREP, node, 'a match without text')
    return { path, line, text }
  })
  return { ...record, matches }
}
