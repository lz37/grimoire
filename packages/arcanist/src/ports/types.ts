import type {
  FsImageTransform,
  McpListResult,
  McpResourcesResult,
  McpResult,
  ReadPage,
  ReloadPreviewResult,
  RequestBinding,
  RequestEvent,
  ResultListResult,
  ResultReadResult,
  ShellLimits,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ImageAttachment } from '#arcanist/domain/image'
import type { Bindings, NodeName, Scope, WorkspaceName } from '#arcanist/domain/scope'
import type { WorkspaceLocation } from '#arcanist/domain/target'

/** One RPC call; sources never know how the link is implemented. */
export interface RpcPort {
  request<T>(
    node: NodeName,
    method: string,
    params: unknown,
    options?: {
      readonly signal?: AbortSignal
      readonly deadlineMs?: number
      readonly binding?: RequestBinding
      /** A host release can delay a workspace open past revocation. */
      readonly beforeSend?: () => void
      /** Audit label: the Agent whose call issued the request. */
      readonly agent?: string
      /** Streaming fragments for a request that answers with events. */
      readonly onEvent?: (event: RequestEvent) => void
      /** Whether a workspace answer should replace the alias mirror. */
      readonly mirror?: boolean
    },
  ): Promise<T>
}

/** One image read: the node-resolved path and the store's reference to it. */
export interface StoredImage {
  /** The path the node resolved, rendered as the model-facing subject. */
  readonly path: string
  /** What the deployment's store saved, with no bytes attached. */
  readonly image: ImageAttachment
  /** The node's observation token, when the stream carried one. */
  readonly version?: string
}

/**
 * The one pixel operation a node applies before it streams an image.
 *
 * This is the wire's own union rather than a second declaration: the host sends
 * it unchanged as `FsImageParams.transform`, so a local copy could drift from
 * the frames it serializes. A `rect` is zero-based display pixels with a
 * positive width and height; a `scale` is finite and above zero. Without one,
 * an image read is the file's own bytes — no decode, no re-encode.
 */
export type ImageTransform = FsImageTransform

/** What one image read may carry beyond its scope and path. */
export interface ImageReadOptions {
  readonly binding?: RequestBinding
  /** Caller cancellation; a host that owns the call binds its own signal. */
  readonly signal?: AbortSignal
  /** Audit label: the Agent whose call issued the image read. */
  readonly agent?: string
  /**
   * The crop or scale the node applies before streaming; absent reads the file
   * as it is. The node answers a transform as PNG, so the attachment store sees
   * the bytes that were actually sent, never a second file on disk.
   */
  readonly transform?: ImageTransform
}

/**
 * Image bytes from one node, saved into the deployment's attachment store.
 *
 * A source asks for an image the same way it asks for a text window — one scope,
 * one path — and the host decides the rest: it streams the bytes from the node,
 * validates the stream against the wire contract, and saves them where the
 * model can refer to them without carrying a base64 payload. A deployment with
 * no store cannot complete an image read at all, so it refuses rather than
 * returning bytes to be printed.
 */
export interface ImagePort {
  read(scope: Scope, path: string, options?: ImageReadOptions): Promise<StoredImage>
}

/** What one stored-result read may carry beyond its provider and id. */
export interface ResultReadInput {
  readonly selector?: readonly string[]
}

/**
 * One complete host-produced body stored under the calling Agent.
 *
 * The address is the provider's own id; the facts let the caller refuse to
 * publish a body the store could not keep whole. `bytes` and `lines` describe
 * what was retained, and the completeness flags describe whether that is the
 * entire body the producer wrote.
 */
export interface StoredHostResult {
  readonly id: string
  readonly bytes: number
  readonly lines: number
  readonly closed: boolean
  readonly source_complete: boolean
  readonly head_dropped: boolean
  readonly partial_first_line: boolean
  readonly incomplete_reason?: string
  readonly createdMs?: number
}

/**
 * The host's own stored execution results, when this deployment has them.
 *
 * One provider per process holds the results a global call produced. The port is
 * deliberately neutral: it receives the calling Agent's own id — ownership is
 * never inferred from a target or from global storage — and the same selector a
 * node read takes, and it answers the wire's own DTOs. The provider owns the
 * bytes, the numbering, the selector grammar, retention and expiry; nothing here
 * parses a range, decodes a record or reads a file.
 */
export interface HostResultPort {
  list(agentId: string, selector?: readonly string[]): Promise<ResultListResult>
  read(agentId: string, id: string, input: ResultReadInput): Promise<ResultReadResult>
  /**
   * Store one complete UTF-8 body under `agentId` and always allocate an
   * address for it, even when it is smaller than an inline budget. A provider
   * without this method cannot publish controller-authored snapshots.
   */
  store?(agentId: string, body: string): Promise<StoredHostResult>
}

/**
 * How one host MCP call is bounded.
 *
 * `timeout` is the validated millisecond budget and `signal` is the
 * caller's own cancellation: both cancel the upstream request itself, never only
 * the host's wait. A host that owns an MCP runtime therefore never leaves
 * unowned work behind when the caller stops waiting.
 */
export interface HostMcpCallOptions {
  readonly programBytes?: number
  /** The calling Agent, which also owns any result stored by this call. */
  readonly agent: string
  /** Required cancellation budget in milliseconds, at least 1. */
  readonly timeout: number
  /** Caller cancellation, when the call has one. */
  readonly signal?: AbortSignal
}

/** How one host MCP resource read is bounded. */
export interface HostMcpResourceOptions {
  /** Program-data budget in bytes; absent requests no raw upstream result. */
  readonly programBytes?: number
}

/** One host tool description rendered by the shared schema-ts core. */
export type HostMcpToolDescription = {
  readonly tool: Json
  readonly page: ReadPage
}

/** One accepted host reload's final server state. */
export type HostMcpReloadOutcome = {
  readonly server: string
  readonly action: 'started' | 'restarted' | 'removed'
  readonly status: 'running' | 'failed' | 'closed'
  readonly error?: { readonly code: string; readonly message: string; readonly data?: Json }
}

/**
 * The host plane's own MCP servers, when this deployment mounted them.
 *
 * The provider reads one shared Markdown page of the selected catalogue, or
 * performs one server/tool/argument exchange within its budget. It answers the
 * wire's own DTOs, owns the network connections, the catalogue it enumerates and the
 * host result an oversized call stored; nothing here speaks an SDK type, parses
 * a selector, or reads a result file. Absent means the deployment has no host
 * MCP plane at all, so a `global` MCP call refuses rather than addressing a node.
 */
export interface HostMcpPort {
  /** All consumers share a runtime, but its live resources belong to concrete Agents. */
  forAgent?(agent: string): HostMcpPort
  releaseAgent?(agent: string): void
  previewReload?(
    agent: string,
    server: string | undefined,
    wait: { readonly signal: AbortSignal; readonly timeout: number },
  ): Promise<ReloadPreviewResult>
  list(server?: string, selector?: readonly string[]): Promise<McpListResult>
  resources(server: string, selector?: readonly string[]): Promise<McpResourcesResult>
  resource(
    server: string,
    uri: string,
    selector?: readonly string[],
    options?: HostMcpResourceOptions,
  ): Promise<McpResult>
  describe(
    server: string,
    tool: string,
    selector?: readonly string[],
  ): Promise<HostMcpToolDescription>
  reload(
    server: string | undefined,
    options: {
      readonly timeout: number
      readonly consent?: { agent: string; revision: string; signal: AbortSignal; admit(): void }
    },
  ): Promise<readonly HostMcpReloadOutcome[]>
  /**
   * Run one tool.
   *
   * The upstream's own answer is returned untouched: a tool-level `isError`
   * result is a successful call, not a transport failure. An answer that
   * crossed the host's inline budget arrives as the same `McpResult` envelope
   * a node produces — an `id` plus its `McpSummary` — so both planes render and
   * continue identically.
   */
  call(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: HostMcpCallOptions,
  ): Promise<McpResult>
}

/** What a workspace open may carry beyond the address it binds. */
export interface WorkspaceOpenOptions {
  /** Refuse a name some other node already remembers, before the node is asked. */
  readonly enforceUniqueName?: boolean
  /**
   * Agent acquiring the lease. Omitted means the node's shared `anonymous`
   * holder, which is what a call outside any Agent must leave absent.
   */
  readonly agent?: string
}

/**
 * What a workspace close may carry beyond the name it closes.
 *
 * The budget bounds only this caller's wait: the node answers `timeout` while
 * the cleanup continues, and a later close joins that cleanup.
 */
export interface WorkspaceCloseOptions {
  /** Caller wait budget in milliseconds. Never cancels the cleanup. */
  readonly timeoutMs: number
  /**
   * Join the host-wide open/close ordering, so a reused name is bound only
   * after this close settled in the mirror.
   */
  readonly coordinateOpen?: boolean
  /** Agent whose lease is closed; omitted means the shared `anonymous` holder. */
  readonly agent?: string
}

/** Workspace alias operations on top of pure resolution. */
export interface BindingPort extends Bindings {
  /**
   * Where one workspace alias currently lives, synchronously.
   *
   * Target authorization needs this before any existence check: a workspace
   * target's node decides which rule applies. It is the mirror's answer, not a
   * liveness probe.
   */
  locate(workspace: WorkspaceName): WorkspaceLocation
  list(
    node?: NodeName,
    permitNode?: (node: string) => boolean,
    options?: { readonly includeHeld?: boolean },
  ): Promise<readonly WorkspaceSummary[]>
  bind(
    node: NodeName,
    path: string,
    name?: string,
    options?: WorkspaceOpenOptions,
  ): Promise<WorkspaceSummary>
  /** Close one lease and answer the registration the node stopped admitting. */
  unbind(node: NodeName, name: string, options: WorkspaceCloseOptions): Promise<WorkspaceSummary>
}

/** Facts for one workspace. The model projection does not expose binding or caller identity. */
export interface WorkspaceSummary {
  readonly node: NodeName
  readonly name: string
  readonly path: string
  readonly status: string
  /** Whether the node still admits work or is closing its registration. */
  readonly lifecycle: string
  /** Agents currently holding a lease; zero once the registration is closing. */
  readonly holderCount: number
  /** Host facts from an opt-in list, not part of the model-facing summary. */
  readonly registration?: string
  readonly heldByCaller?: boolean
  readonly mcp?: readonly string[]
  readonly lsp?: readonly string[]
}

/** One node as the model sees it. */
export interface NodeInfo {
  readonly defaultWorkdir?: string
  readonly shellLimits?: ShellLimits
  readonly shells?: readonly string[]
  readonly name: string
  readonly online: boolean
  readonly machine?: string
  readonly nodeId?: string
  readonly version?: string
  readonly description?: string
  readonly agentsRoot?: string
  readonly capabilities?: readonly string[]
}

/** Registry projection; the adapter backs it with the sigil registry. */
export interface NodeRegistryPort {
  list(): Promise<readonly NodeInfo[]>
  info(name: string): Promise<NodeInfo | undefined>
  /** Current aliases for synchronous host memory discovery, including known offline nodes. */
  aliases?(): Iterable<string>
  /** Identity behind one name, synchronously, for the workspace mirror fence. */
  nodeId(name: string): string | undefined
  /** Current admission, independent of whether the node advertised a result store. */
  onlineGeneration?(nodeId: string): number | undefined
  resultRetention?(
    nodeId: string,
  ):
    | { readonly idle_ttl_ms: number; readonly max_lifetime_ms: number; readonly store_id?: string }
    | undefined
}

/** One global-layer entry. */
export type GlobalEntry = {
  readonly file: string
  readonly bytes: number
  readonly updatedAt: number
}

/** The global layer, backed by the storage domain. */
export interface GlobalStorePort {
  /** Every valid stored global file, sorted by virtual path. */
  list(): Promise<readonly GlobalEntry[]>
  read(file: string): Promise<{ readonly body: string; readonly updatedAt: number }>
  write(
    file: string,
    body: string,
    expected?: string | null,
  ): Promise<{ readonly updatedAt: number }>
  /**
   * Remove one removal unit: a file path or a whole skill directory.
   *
   * A guarded removal supplies the exact membership and version expected for
   * every concrete stored key. Storage compares both directions inside its
   * serialized removal: a disappeared member is stale, an unexpected present
   * member is not observed, and neither case deletes any member.
   */
  delete(
    file: string,
    guard?: { readonly versions: Readonly<Record<string, string>> },
  ): Promise<void>
}

/** Time, injected so tests do not sleep. */
export interface Clock {
  now(): number
}

/** Tool timing. */
export interface Metrics {
  observe(tool: string, milliseconds: number, agentId: string): void
}

/**
 * The write/edit guard sent to the node.
 *
 * `version` names the exact revision the caller read. `observed` says "this
 * caller has no version to name" and asks the node to apply its own
 * read-before-write rule — the node owns whether, and for how long, a read
 * authorizes a write. `absent` names a target that must not exist yet.
 */
export type Precondition =
  | { readonly kind: 'version'; readonly version: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'observed' }

/**
 * The node owns version validity. A confirmed removal (null) requires a
 * guarded create, unlike an unknown path (undefined) which uses its watch.
 */
export interface ObservationStore {
  get(scope: Scope, path: string): string | null | undefined
  record(scope: Scope, path: string, version: string | null): void
  /** Forget everything; the adapter calls this on plugin unload. */
  clear(): void
}

function observationKey(scope: Scope, path: string): string {
  return `${scope.node}\0${scope.workspace ?? ''}\0${path}`
}

/** In-memory versions, keyed by node, workspace, and path. */
export class MemoryObservationStore implements ObservationStore {
  readonly #versions = new Map<string, string | null>()

  get(scope: Scope, path: string): string | null | undefined {
    return this.#versions.get(observationKey(scope, path))
  }

  record(scope: Scope, path: string, version: string | null): void {
    this.#versions.set(observationKey(scope, path), version)
  }

  clear(): void {
    this.#versions.clear()
  }
}
