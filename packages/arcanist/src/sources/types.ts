import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type {
  HostMcpCallOptions,
  ResultReadInput,
  WorkspaceCloseOptions,
  WorkspaceOpenOptions,
} from '#arcanist/ports/types'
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
  readonly selector?: readonly string[]
}

/** One LSP operation: the flat tool surface's native query families. */
export type LspOp =
  | 'diagnostics'
  | 'definition'
  | 'implementation'
  | 'type_definition'
  | 'references'
  | 'hover'
  | 'symbols'
  | 'code_actions'
  | 'rename'
  | 'rename_file'
  | 'request'
  | 'status'
  | 'capabilities'
  | 'reload'

/**
 * One LSP request.
 *
 * The wire families share one input record because the operation layer selects
 * the method: a position query reads `line` with `column` or `symbol`, a symbol
 * listing reads `path` and `query`, a rename reads `newName`, and a raw request
 * reads `method` plus an optional parsed `payload`. `deadlineMs` is the call's
 * bounded budget; every flat tool's required `timeout` seconds becomes it.
 */
export interface LspInput {
  readonly server?: string
  readonly path?: string
  readonly line?: number
  readonly column?: number
  readonly symbol?: string
  readonly includeDeclaration?: boolean
  readonly query?: string
  readonly apply?: boolean
  readonly newName?: string
  readonly method?: string
  readonly payload?: unknown
  readonly selector?: readonly string[]
  /**
   * The page the node should produce. Only diagnostics, definition,
   * implementation, hover and code actions accept `logical`; the node refuses
   * it elsewhere, so the operation layer never sends it to the item actions.
   */
  readonly selectorProfile?: 'item' | 'logical'
  readonly deadlineMs?: number
}

/**
 * One shell run.
 *
 * `maxBytes` is the inline budget of the *whole* result: the node folds both pipes
 * into one stream, answers inside that budget without storing anything, and past
 * it hands back an `id` that `result` pages. It is the caller's policy, not the
 * node's, which is why it travels with the call.
 */
export interface ShellInput {
  readonly workdir: string
  readonly command: string
  readonly shell?: string
  /**
   * Short human-readable command summary. It is job metadata, so only a
   * background start carries it; a foreground run has no job to describe.
   */
  readonly description?: string
  readonly runInBackground?: boolean
  readonly timeoutMs?: number
  readonly maxBytes?: number
}

/** One job kill: the node that owns it and the id `shell` answered with. */
export interface JobKillInput {
  readonly node: string
  readonly id: string
}

/** A target permission predicate applied before listing and pagination. */
export type NodeFilter = (node: string) => boolean

/** Node registry. */
export interface NodeSource {
  list(selector?: readonly string[], filter?: NodeFilter): Promise<Produced>
  /**
   * Every registry name this call may address, in registry order.
   *
   * Enumeration is not a page: a fan-out that omits targets needs all names,
   * so this never truncates and never renders. The predicate is the same one
   * `list` takes.
   */
  names(filter?: NodeFilter): Promise<readonly string[]>
  /**
   * One node. An absent selector answers the whole document for legacy callers;
   * a selector array — even an empty one — pages the description text only, with
   * identity complete.
   */
  info(node: string, selector?: readonly string[]): Promise<Produced>
  /** The dsh host's own global virtual node: identity and status, no files. */
  global(selector?: readonly string[]): Promise<Produced>
}

/** Node/RPC and workspace-row predicates for one permission-filtered listing. */
export interface WorkspaceFilter {
  readonly node: NodeFilter
  readonly workspace: (node: string, workspace: string) => boolean
}

/** Workspace aliases and lifecycle. */
export interface WorkspaceSource {
  list(node?: string, selector?: readonly string[], filter?: WorkspaceFilter): Promise<Produced>
  open(node: string, path: string, name?: string, options?: WorkspaceOpenOptions): Promise<Produced>
  /**
   * Stop admitting work and end the registration. The answer is the native
   * close: a successful cleanup reports `lifecycle: closing` with no holders,
   * while a timeout or refusal is the node's own error, unchanged.
   */
  close(node: string, name: string, options: WorkspaceCloseOptions): Promise<Produced>
  reload(node: string, name: string): Promise<Produced>
  /**
   * One workspace. An absent selector answers the legacy split `mcp`/`lsp` name
   * lists; a selector array pages the merged service rows, identity complete.
   */
  status(node: string, name: string, selector?: readonly string[]): Promise<Produced>
}

/** Files on a node. */
export interface FsSource {
  read(scope: Scope, path: string, window: Window): Promise<Produced>
  write(scope: Scope, path: string, content: string): Promise<Produced>
  edit(scope: Scope, path: string, op: EditOp): Promise<Produced>
  delete(scope: Scope, path: string, recursive: boolean): Promise<Produced>
  glob(scope: Scope, path: string, pattern: string, selector?: readonly string[]): Promise<Produced>
  grep(scope: Scope, path: string, pattern: string, options: GrepOpts): Promise<Produced>
}

/** MCP servers and tools at global, node, or workspace targets. */
export interface McpNodeCallOptions {
  readonly deadlineMs?: number
  readonly signal?: AbortSignal
}

export interface McpSource {
  list(
    scope: Scope | undefined,
    server?: string,
    selector?: readonly string[],
    surface?: ToolSurface,
  ): Promise<Produced>
  /**
   * One tool. An absent selector answers the whole rendered document; a selector
   * array pages it as real lines, schema body included.
   */
  describe(
    scope: Scope,
    server: string,
    tool: string,
    selector?: readonly string[],
    surface?: ToolSurface,
  ): Promise<Produced>
  resources(
    scope: Scope,
    server: string,
    selector?: readonly string[],
    surface?: ToolSurface,
  ): Promise<Produced>
  call(
    scope: Scope,
    server: string,
    tool: string,
    args: unknown,
    maxBytes?: number,
    surface?: ToolSurface,
    options?: McpNodeCallOptions,
  ): Promise<Produced>
  resource(
    scope: Scope,
    server: string,
    uri: string,
    selector?: readonly string[],
    maxBytes?: number,
    surface?: ToolSurface,
  ): Promise<Produced>
  control(scope: Scope, op: 'start' | 'stop' | 'restart', server?: string): Promise<Produced>
  reload(scope: Scope, server: string | undefined, timeout: number): Promise<Produced>
  /**
   * The host plane's catalog for a `global` target.
   *
   * The deployment's host MCP provider answers; a deployment without one
   * refuses `mcp_unavailable` instead of addressing a node. Rendering is the
   * same catalog renderer the node plane uses, so both planes page identically.
   */
  hostList(server?: string, selector?: readonly string[], surface?: ToolSurface): Promise<Produced>
  hostResources(
    server: string,
    selector?: readonly string[],
    surface?: ToolSurface,
  ): Promise<Produced>
  hostResource(
    server: string,
    uri: string,
    selector?: readonly string[],
    maxBytes?: number,
    surface?: ToolSurface,
  ): Promise<Produced>
  hostDescribe(
    server: string,
    tool: string,
    selector?: readonly string[],
    surface?: ToolSurface,
  ): Promise<Produced>
  hostReload(server: string | undefined, timeout: number): Promise<Produced>
  /**
   * One tool on the host plane for a `global` target.
   *
   * The required contract `timeout` and the caller's signal travel with the
   * call and cancel the upstream request; an oversized answer is the same
   * stored-result envelope the node returns. A deployment without a host
   * provider refuses `mcp_unavailable`, and nothing falls back to a node.
   */
  hostCall(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: HostMcpCallOptions,
    surface?: ToolSurface,
  ): Promise<Produced>
}

/** Which public tool spelling a continuation must name. */
export type ToolSurface = 'grouped' | 'flat'

/** Language servers. */
export interface LspSource {
  list(
    scope: Scope | undefined,
    selector?: readonly string[],
    deadlineMs?: number,
    surface?: ToolSurface,
  ): Promise<Produced>
  query(scope: Scope, op: LspOp, input: LspInput, surface?: ToolSurface): Promise<Produced>
}

/** The dsh-side global layer. */
export interface GlobalSource {
  list(selector?: readonly string[]): Promise<Produced>
  read(file: string, selector?: readonly string[]): Promise<Produced>
  write(file: string, body: string): Promise<Produced>
  edit(file: string, op: EditOp): Promise<Produced>
  delete(file: string): Promise<Produced>
}

/** The host's own result store: no node and no workspace holds these bytes. */
export interface HostResultPlace {
  readonly kind: 'global'
}

/**
 * Where one stored-result call reads from.
 *
 * A node or workspace scope keeps the node's own provider; the host place
 * selects the deployment's host provider. The target the call already resolved
 * to is the only input — a result never moves between the two stores, and one
 * store is never used as a fallback for the other.
 */
export type ResultPlace = Scope | HostResultPlace

/** Stored results: the ones `shell`, a job or a global call produced. */
export interface ResultSource {
  list(place: ResultPlace, selector?: readonly string[], surface?: ToolSurface): Promise<Produced>
  read(
    place: ResultPlace,
    id: string,
    input: ResultReadInput,
    surface?: ToolSurface,
  ): Promise<Produced>
}

/** Remote shell. */
export interface ShellSource {
  run(scope: Scope, input: ShellInput): Promise<Produced>
}

/** Background jobs. Their output is a stored result, read through `result`. */
export interface JobSource {
  list(scope: Scope, selector?: readonly string[]): Promise<Produced>
  kill(input: JobKillInput): Promise<Produced>
}

/** `all` waits for every reference; `any` returns on the first terminal one. */
export type WaitMode = 'all' | 'any'

/** One background job a wait addresses, already resolved to its node. */
export interface WaitJobRef {
  readonly node: string
  readonly id: string
}

/** One job row in a settled wait: only state, never the job's output. */
export interface WaitJobRow {
  readonly node: string
  readonly id: string
  readonly status: string
}

/** One subagent row in a settled wait: only state, never its final text. */
export interface WaitSubagentRow {
  readonly id: string
  readonly status: string
  readonly stopReason?: string
}

/**
 * What one wait settled on.
 *
 * `outcome` is the interruption reason: `ready` means the requested mode was
 * satisfied, `timeout` means the caller's budget expired, `cancelled` means the
 * wait itself was abandoned, and `message` means an incoming message or advisory
 * interrupted it. `pendingJobs` and `pendingSubagents` name what was not
 * terminal at that answer; the work itself is never stopped by a wait.
 */
export interface WaitResult {
  readonly jobs: readonly WaitJobRow[]
  readonly subagents: readonly WaitSubagentRow[]
  readonly pendingJobs: readonly WaitJobRef[]
  readonly pendingSubagents: readonly string[]
  readonly outcome: 'ready' | 'timeout' | 'cancelled' | 'message'
}

/** One wait request after its references were resolved and authorized. */
export interface WaitInput {
  /** Agent whose message stream an interruption is observed on. */
  readonly agentId: string
  readonly jobs: readonly WaitJobRef[]
  readonly subagents: readonly string[]
  readonly mode: WaitMode
  readonly timeoutMs: number
  readonly signal: AbortSignal
}

/**
 * Waiting for jobs and subagents.
 *
 * The deployment's host adapter owns the wait: it groups the references by
 * node, merges the node answers with its subagent ledger, and reports what was
 * pending when the wait ended. The core only resolves and authorizes the
 * references, so no node RPC or dsh type appears here.
 */
export interface WaitSource {
  settle(input: WaitInput): Promise<WaitResult>
}
