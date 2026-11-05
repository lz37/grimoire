import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type { ToolOutcome } from '#arcanist/tools/outcome'

/** One literal edit. */
export interface EditOp {
  readonly oldString: string
  readonly newString: string
  readonly replaceAll: boolean
}

/** Search options. */
export interface GrepOpts {
  readonly mode?: 'content' | 'count'
}

/** One LSP operation. */
export type LspOp = 'diagnostics' | 'definition' | 'references' | 'hover'

/** One LSP position and optional declaration toggle. */
export interface LspInput {
  readonly server?: string
  readonly path: string
  readonly line?: number
  readonly column?: number
  readonly includeDeclaration?: boolean
}

/** One shell run. */
export interface ShellInput {
  readonly workdir: string
  readonly command: string
  readonly shell?: string
  readonly runInBackground?: boolean
  readonly timeoutMs?: number
}

/** Job cursors. */
export interface JobOutputInput {
  readonly jobId: string
  readonly fromSeq?: number
  readonly limitBytes?: number
}

export interface JobKillInput {
  readonly jobId: string
}

/** Node registry. */
export interface NodeSource {
  list(): Promise<ToolOutcome>
  info(node: string): Promise<ToolOutcome>
}

/** Workspace aliases and lifecycle. */
export interface WorkspaceSource {
  list(node?: string): Promise<ToolOutcome>
  open(node: string, path: string, name?: string): Promise<ToolOutcome>
  close(node: string, name: string): Promise<ToolOutcome>
  reload(node: string, name: string): Promise<ToolOutcome>
  status(node: string, name: string): Promise<ToolOutcome>
}

/** Files on a node. */
export interface FsSource {
  read(scope: Scope, path: string, window: Window): Promise<ToolOutcome>
  write(scope: Scope, path: string, content: string): Promise<ToolOutcome>
  edit(scope: Scope, path: string, op: EditOp): Promise<ToolOutcome>
  delete(scope: Scope, path: string, recursive: boolean): Promise<ToolOutcome>
  glob(scope: Scope, path: string, pattern: string): Promise<ToolOutcome>
  grep(scope: Scope, path: string, pattern: string, options: GrepOpts): Promise<ToolOutcome>
}

/** MCP servers and tools. */
export interface McpSource {
  list(scope: Scope | undefined, server?: string): Promise<ToolOutcome>
  call(scope: Scope, server: string, tool: string, args: unknown): Promise<ToolOutcome>
  resource(scope: Scope, server: string, uri: string): Promise<ToolOutcome>
  control(scope: Scope, op: 'start' | 'stop' | 'restart', server?: string): Promise<ToolOutcome>
}

/** Language servers. */
export interface LspSource {
  list(scope: Scope | undefined): Promise<ToolOutcome>
  query(scope: Scope, op: LspOp, input: LspInput): Promise<ToolOutcome>
}

/** The dsh-side global layer. */
export interface GlobalSource {
  list(): Promise<ToolOutcome>
  read(file: string): Promise<ToolOutcome>
  write(file: string, body: string): Promise<ToolOutcome>
  edit(file: string, op: EditOp): Promise<ToolOutcome>
  delete(file: string): Promise<ToolOutcome>
}

/** Per-agent result snapshots. */
export interface ResultSource {
  list(agentId: string): Promise<ToolOutcome>
  read(agentId: string, id: string, window: Window): Promise<ToolOutcome>
}

/** Remote shell. */
export interface ShellSource {
  run(scope: Scope, input: ShellInput): Promise<ToolOutcome>
}

/** Background jobs. */
export interface JobSource {
  output(input: JobOutputInput): Promise<ToolOutcome>
  list(scope: Scope): Promise<ToolOutcome>
  kill(input: JobKillInput): Promise<ToolOutcome>
}
