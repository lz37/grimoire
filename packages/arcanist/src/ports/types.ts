import type { ImageAttachment } from '#arcanist/domain/image'
import type { Bindings, NodeName, Scope } from '#arcanist/domain/scope'

/** One RPC call; sources never know how the link is implemented. */
export interface RpcPort {
  request<T>(
    node: NodeName,
    method: string,
    params: unknown,
    options?: {
      readonly signal?: AbortSignal
      readonly deadlineMs?: number
    },
  ): Promise<T>
}

/** One image read: the node-resolved path and the store's reference to it. */
export interface StoredImage {
  /** The path the node resolved, rendered as the model-facing subject. */
  readonly path: string
  /** What the deployment's store saved, with no bytes attached. */
  readonly image: ImageAttachment
}

/** What one image read may carry beyond its scope and path. */
export interface ImageReadOptions {
  /** Caller cancellation; a host that owns the call binds its own signal. */
  readonly signal?: AbortSignal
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

/** Workspace alias operations on top of pure resolution. */
export interface BindingPort extends Bindings {
  list(node?: NodeName): Promise<readonly WorkspaceSummary[]>
  bind(node: NodeName, path: string, name?: string): Promise<WorkspaceSummary>
  unbind(node: NodeName, name: string): Promise<void>
}

/** One workspace alias as the model sees it. */
export interface WorkspaceSummary {
  readonly node: NodeName
  readonly name: string
  readonly path: string
  readonly status: string
  readonly mcp?: readonly string[]
  readonly lsp?: readonly string[]
}

/** One node as the model sees it. */
export interface NodeInfo {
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
}

/** One global-layer entry. */
export interface GlobalEntry {
  readonly file: string
  readonly bytes: number
  readonly updatedAt: number
}

/** One result snapshot summary. */
export interface ResultSummary {
  readonly id: string
  readonly kind: string
  readonly bytes: number
}

/** The global layer, backed by the storage domain. */
export interface GlobalStorePort {
  list(): Promise<readonly GlobalEntry[]>
  read(file: string): Promise<{ readonly body: string; readonly updatedAt: number }>
  write(file: string, body: string): Promise<{ readonly updatedAt: number }>
  delete(file: string): Promise<void>
}

/** In-memory result snapshots. */
export interface ResultStorePort {
  list(agentId: string): Promise<readonly ResultSummary[]>
  read(agentId: string, id: string, offset: number, limit: number): Promise<unknown>
}

/** Time, injected so tests do not sleep. */
export interface Clock {
  now(): number
}

/** Tool timing. */
export interface Metrics {
  observe(tool: string, milliseconds: number, agentId: string): void
}
