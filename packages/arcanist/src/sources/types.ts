import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type { Produced } from '#arcanist/tools/produced'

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
  list(): Promise<Produced>
  info(node: string): Promise<Produced>
}

/** Workspace aliases and lifecycle. */
export interface WorkspaceSource {
  list(node?: string): Promise<Produced>
  open(node: string, path: string, name?: string): Promise<Produced>
  close(node: string, name: string): Promise<Produced>
  reload(node: string, name: string): Promise<Produced>
  status(node: string, name: string): Promise<Produced>
}

/** Files on a node. */
export interface FsSource {
  read(scope: Scope, path: string, window: Window): Promise<Produced>
  write(scope: Scope, path: string, content: string): Promise<Produced>
  edit(scope: Scope, path: string, op: EditOp): Promise<Produced>
  delete(scope: Scope, path: string, recursive: boolean): Promise<Produced>
  glob(scope: Scope, path: string, pattern: string): Promise<Produced>
  grep(scope: Scope, path: string, pattern: string, options: GrepOpts): Promise<Produced>
}

/** MCP servers and tools. */
export interface McpSource {
  list(scope: Scope | undefined, server?: string): Promise<Produced>
  call(scope: Scope, server: string, tool: string, args: unknown): Promise<Produced>
  resource(scope: Scope, server: string, uri: string): Promise<Produced>
  control(scope: Scope, op: 'start' | 'stop' | 'restart', server?: string): Promise<Produced>
}

/** Language servers. */
export interface LspSource {
  list(scope: Scope | undefined): Promise<Produced>
  query(scope: Scope, op: LspOp, input: LspInput): Promise<Produced>
}

/** The dsh-side global layer. */
export interface GlobalSource {
  list(): Promise<Produced>
  read(file: string): Promise<Produced>
  write(file: string, body: string): Promise<Produced>
  edit(file: string, op: EditOp): Promise<Produced>
  delete(file: string): Promise<Produced>
}

/** Per-agent result snapshots. */
export interface ResultSource {
  list(agentId: string): Promise<Produced>
  read(agentId: string, id: string, window: Window): Promise<Produced>
}

/** Remote shell. */
export interface ShellSource {
  run(scope: Scope, input: ShellInput): Promise<Produced>
}

/** Background jobs. */
export interface JobSource {
  output(input: JobOutputInput): Promise<Produced>
  list(scope: Scope): Promise<Produced>
  kill(input: JobKillInput): Promise<Produced>
}
