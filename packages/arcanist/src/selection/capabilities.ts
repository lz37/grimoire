/**
 * The reading actions the shared Rust core serves.
 *
 * Every action uses the same line profile: logical lines, their folded overlay,
 * `raw` numbering, and the `folded:1-2000` window an absent selector names. The
 * action id is therefore the whole capability — it names the action in errors —
 * and a table entry carries no rule of its own. Runtime validation and the core
 * read these ids; a capability that ever differs gains a field here and nowhere
 * else.
 */
export interface ReadCapability {
  readonly action: string
}

export const READ_CAPABILITIES = {
  'read.text': { action: 'read.text' },
  'read.directory': { action: 'read.directory' },
  'result.read': { action: 'result.read' },
  'result.list': { action: 'result.list' },
  'global.read': { action: 'global.read' },
  'global.list': { action: 'global.list' },
  'node.list': { action: 'node.list' },
  'node.info': { action: 'node.info' },
  'memory.recall': { action: 'memory.recall' },
  'workspace.list': { action: 'workspace.list' },
  'workspace.status': { action: 'workspace.status' },
  'job.list': { action: 'job.list' },
  'mcp.list': { action: 'mcp.list' },
  'mcp.resources': { action: 'mcp.resources' },
  'mcp.resource.text': { action: 'mcp.resource.text' },
  'mcp.tool_describe': { action: 'mcp.tool_describe' },
  'lsp.list': { action: 'lsp.list' },
  'lsp.status': { action: 'lsp.status' },
  'lsp.capabilities': { action: 'lsp.capabilities' },
  'lsp.diagnostics': { action: 'lsp.diagnostics' },
  'lsp.definition': { action: 'lsp.definition' },
  'lsp.implementation': { action: 'lsp.implementation' },
  'lsp.type_definition': { action: 'lsp.type_definition' },
  'lsp.references': { action: 'lsp.references' },
  'lsp.hover': { action: 'lsp.hover' },
  'lsp.symbols': { action: 'lsp.symbols' },
  'lsp.code_actions': { action: 'lsp.code_actions' },
  glob: { action: 'glob' },
  'grep.content': { action: 'grep.content' },
  'grep.count': { action: 'grep.count' },
} as const satisfies Record<string, ReadCapability>

export type CapabilityName = keyof typeof READ_CAPABILITIES
