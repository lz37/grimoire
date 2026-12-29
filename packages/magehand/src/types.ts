/** CLI executable name shared by dispatch and help output. */
export const TARGETCALL = 'targetcall'

/** Fixed native entry aliases; all three names are the same injection entry. */
export const TARGETCALL_ALIASES = ['__targetcall', 'tgtcl'] as const

/**
 * Built-in capability families routed by `targetcall <family> <verb>`; `reload`
 * routes as `targetcall reload <layer> ...`.
 */
export const BUILTIN_FAMILIES = [
  'result',
  'memory',
  'skill',
  'command',
  'host',
  'job',
  'node',
  'ws',
  'reload',
] as const

export type BuiltinFamily = (typeof BUILTIN_FAMILIES)[number]

/** One effective MCP, LSP, or built-in tool descriptor visible to a shell. */
export interface CommandEntry {
  /**
   * Effective target: `global`, `node:<node>`, or `ws:<workspace>`. Builtin
   * entries carry the exact authorized layer target, or omit it only for
   * layer-independent entries such as results and scoped aggregates.
   */
  readonly target?: string
  /** MCP server name; absent identifies an LSP or builtin tool. */
  readonly server?: string
  /** MCP tool name, LSP contract tool name, or builtin verb. */
  readonly name: string
  readonly description: string
  readonly schema: Record<string, unknown>
  /**
   * Canonical MCP argument names explicitly required by the server's input
   * schema. Absent when the summary cannot state them unconditionally.
   */
  readonly required?: readonly string[]
  /** Builtin family; absent identifies an MCP or LSP entry. */
  readonly family?: BuiltinFamily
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
export type CommandKind = 'mcp' | 'lsp' | 'builtin'

/** Resolved metadata for one effective descriptor. */
export interface CommandView {
  readonly entry: CommandEntry
  readonly kind: CommandKind
  readonly layer?: CommandLayer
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

/** One validated WASM route plan for an argv. */
export type CommandRoute = {
  readonly json: boolean
  readonly help: boolean
  readonly offset: number
} & (
  | { readonly kind: 'alias'; readonly name: string }
  | {
      readonly kind: 'mcp'
      readonly layer: string
      readonly server: string
      readonly tool: string
    }
  | { readonly kind: 'lsp'; readonly method: string }
  | { readonly kind: 'reload'; readonly layer: string }
  | { readonly kind: 'builtin'; readonly topic: string }
  | { readonly kind: 'list' }
  | {
      readonly kind: 'entry'
      readonly family: BuiltinFamily
      readonly verb: string
      readonly layer?: string
    }
)
