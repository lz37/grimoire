/**
 * Relative budgets for one node request, owned by the core.
 *
 * The node answers within the same budget it always had; moving the table here
 * keeps the transport (sigil) from knowing which RPC method is a listing, a
 * mutation, or a long shell run. A deployment may override the whole table.
 */

/** Default request budget for a small read or a listing. */
export const DEFAULT_DEADLINE_MS = 10_000

/** Longest any one request may take; methods that legitimately run long override it. */
export const DEADLINE_BY_METHOD: Readonly<Record<string, number>> = {
  'fs.stat': 30_000,
  'fs.list': 30_000,
  'fs.read': 30_000,
  'fs.write': 30_000,
  'fs.edit': 30_000,
  'fs.delete': 30_000,
  'search.glob': 30_000,
  'search.grep': 30_000,
  // A node kills the command at its own budget and answers with what it
  // produced; this only bounds an answer that never arrives.
  'shell.run': 605_000,
  'shell.start': 30_000,
  'result.read': 15_000,
  'result.list': 10_000,
  'result.release': 15_000,
  'job.list': 10_000,
  'job.kill': 15_000,
  'workspace.list': 10_000,
  'workspace.status': 10_000,
  'workspace.reload': 60_000,
  'workspace.open': 60_000,
  'workspace.close': 10_000,
  'mcp.list': 30_000,
  'mcp.describe': 30_000,
  'mcp.call': 120_000,
  'mcp.start': 60_000,
  'mcp.stop': 60_000,
  'mcp.restart': 60_000,
  'lsp.diagnostics': 60_000,
  'lsp.definition': 30_000,
  'lsp.references': 30_000,
  'lsp.hover': 30_000,
}

/** Resolve one method's budget, allowing a caller override. */
export function deadlineFor(
  method: string,
  overrides?: Readonly<Record<string, number>>,
  explicit?: number,
): number {
  return explicit ?? overrides?.[method] ?? DEADLINE_BY_METHOD[method] ?? DEFAULT_DEADLINE_MS
}
