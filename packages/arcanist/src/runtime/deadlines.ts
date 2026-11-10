/**
 * Relative budgets for one node request, owned by the core.
 *
 * The node answers within the same budget it always had; moving the table here
 * keeps the transport (sigil) from knowing which RPC method is a listing, a
 * mutation, or a long shell run. A deployment may override the whole table.
 */
import {
  METHOD_FS_DELETE,
  METHOD_FS_EDIT,
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_JOB_KILL,
  METHOD_JOB_LIST,
  METHOD_LSP_DEFINITION,
  METHOD_LSP_DIAGNOSTICS,
  METHOD_LSP_HOVER,
  METHOD_LSP_REFERENCES,
  METHOD_MCP_CALL,
  METHOD_MCP_DESCRIBE,
  METHOD_MCP_LIST,
  METHOD_MCP_RESTART,
  METHOD_MCP_START,
  METHOD_MCP_STOP,
  METHOD_RESULT_LIST,
  METHOD_RESULT_READ,
  METHOD_RESULT_RELEASE,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  METHOD_SHELL_RUN,
  METHOD_SHELL_START,
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_RELOAD,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

/** Default request budget for a small read or a listing. */
export const DEFAULT_DEADLINE_MS = 10_000

/** Longest any one request may take; methods that legitimately run long override it. */
export const DEADLINE_BY_METHOD: Readonly<Record<string, number>> = {
  [METHOD_FS_STAT]: 30_000,
  [METHOD_FS_LIST]: 30_000,
  [METHOD_FS_READ]: 30_000,
  [METHOD_FS_WRITE]: 30_000,
  [METHOD_FS_EDIT]: 30_000,
  [METHOD_FS_DELETE]: 30_000,
  [METHOD_SEARCH_GLOB]: 30_000,
  [METHOD_SEARCH_GREP]: 30_000,
  // A node kills the command at its own budget and answers with what it
  // produced; this only bounds an answer that never arrives.
  [METHOD_SHELL_RUN]: 605_000,
  [METHOD_SHELL_START]: 30_000,
  [METHOD_RESULT_READ]: 15_000,
  [METHOD_RESULT_LIST]: 10_000,
  [METHOD_RESULT_RELEASE]: 15_000,
  [METHOD_JOB_LIST]: 10_000,
  [METHOD_JOB_KILL]: 15_000,
  [METHOD_WORKSPACE_LIST]: 10_000,
  [METHOD_WORKSPACE_STATUS]: 10_000,
  [METHOD_WORKSPACE_RELOAD]: 60_000,
  [METHOD_WORKSPACE_OPEN]: 60_000,
  [METHOD_WORKSPACE_CLOSE]: 10_000,
  [METHOD_MCP_LIST]: 30_000,
  [METHOD_MCP_DESCRIBE]: 30_000,
  [METHOD_MCP_CALL]: 120_000,
  [METHOD_MCP_START]: 60_000,
  [METHOD_MCP_STOP]: 60_000,
  [METHOD_MCP_RESTART]: 60_000,
  [METHOD_LSP_DIAGNOSTICS]: 60_000,
  [METHOD_LSP_DEFINITION]: 30_000,
  [METHOD_LSP_REFERENCES]: 30_000,
  [METHOD_LSP_HOVER]: 30_000,
}

/** Resolve one method's budget, allowing a caller override. */
export function deadlineFor(
  method: string,
  overrides?: Readonly<Record<string, number>>,
  explicit?: number,
): number {
  return explicit ?? overrides?.[method] ?? DEADLINE_BY_METHOD[method] ?? DEFAULT_DEADLINE_MS
}
