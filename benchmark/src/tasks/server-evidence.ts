import fs from 'node:fs'
import path from 'node:path'

interface TraceEntry {
  readonly method?: unknown
  readonly tool?: unknown
  readonly arguments?: unknown
  readonly params?: {
    readonly textDocument?: { readonly uri?: unknown }
    readonly position?: { readonly line?: unknown; readonly character?: unknown }
    readonly context?: { readonly includeDeclaration?: unknown }
  }
}

function trace(file: string): readonly TraceEntry[] | undefined {
  try {
    const entries: TraceEntry[] = []
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
      entries.push(parsed)
    }
    return entries
  } catch {
    return undefined
  }
}

/**
 * Real-call-path proof from the isolated fixture servers' own authenticated
 * stdio traces: both configured language servers received the exact
 * references query, and the workspace owner MCP server received one owner
 * call for each protected reference line.
 */
export function impactServerProof(
  observations: string,
  expected: readonly { readonly content: string }[],
): boolean {
  for (const server of ['semantic', 'broken']) {
    const entries = trace(path.join(observations, `lsp-${server}.jsonl`))
    if (entries === undefined) return false
    const uri = 'file:///work/src/registry.mjs'
    const opened = entries.some(
      (entry) => entry.method === 'textDocument/didOpen' && entry.params?.textDocument?.uri === uri,
    )
    const requests = entries.filter((entry) => entry.method === 'textDocument/references')
    if (!opened || requests.length !== 1) return false
    const { params } = requests[0]
    if (
      params?.textDocument?.uri !== uri ||
      params.position?.line !== 0 ||
      params.position?.character !== 13 ||
      params.context?.includeDeclaration !== true
    )
      return false
  }
  const mcp = trace(path.join(observations, 'mcp-owner.jsonl'))
  if (mcp === undefined) return false
  const remaining = new Set(expected.map((row) => row.content))
  for (const entry of mcp) {
    if (entry.method !== 'tools/call') continue
    if (entry.tool !== 'owner') return false
    const args = entry.arguments
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
    const text = (args as Record<string, unknown>).text
    if (typeof text !== 'string' || !remaining.delete(text)) return false
  }
  return remaining.size === 0
}
