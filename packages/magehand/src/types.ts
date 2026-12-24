/** CLI executable name shared by dispatch and help output. */
export const TOOLCALL = 'toolcall'

/** One effective MCP or LSP tool descriptor visible to a shell. */
export interface CommandEntry {
  /** Effective target: `global`, `node:<node>`, or `ws:<workspace>`. */
  readonly target: string
  /** MCP server name; absent identifies an LSP tool. */
  readonly server?: string
  /** MCP tool name, or LSP contract tool name (`lsp_hover`, `hover`, ...). */
  readonly name: string
  readonly description: string
  readonly schema: Record<string, unknown>
}

export interface CommandInvokeResult {
  readonly value: unknown
  readonly text: string
  readonly isError?: boolean
  /** A non-fatal diagnostic written to stderr even when the call succeeds. */
  readonly warning?: string
}

export type CommandInvoke = (
  entry: CommandEntry,
  input: Record<string, unknown>,
) => Promise<CommandInvokeResult>

export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exit_code: number
}

/** Optional per-entry schema lookup; used only when one command is selected. */
export type SchemaResolver = (entry: CommandEntry) => Promise<Record<string, unknown>>

export type CommandLayer = 'ws' | 'node' | 'global'
export type CommandKind = 'mcp' | 'lsp'

/** Resolved metadata for one effective descriptor. */
export interface CommandView {
  readonly entry: CommandEntry
  readonly kind: CommandKind
  readonly layer: CommandLayer
  readonly aliases: readonly string[]
  readonly fullName?: string
  readonly shortName?: string
  readonly lspName?: string
  readonly method?: string
}

/** One discovery row; `name` is an invokable alias. */
export interface CommandListing {
  readonly name: string
  readonly description: string
  readonly view: CommandView
  readonly ambiguous: boolean
}
