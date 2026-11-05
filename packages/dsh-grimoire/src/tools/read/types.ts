/**
 * The read view's resource contract.
 *
 * Every readable `res://` root is one {@link ReadResource}: it parses its own
 * addresses into a discriminated plan, loads the text or filesystem window, and
 * narrows replayed values. The tool routes by the address root and then calls
 * the adapter, so adding a kind never edits the dispatcher and never grows an
 * if/else chain.
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ReadResolution, ImageMediaType } from 'sigil'
import type { ResultStore } from '#src/results/store'
import type { RemoteFsDeps } from '#src/tools/remote'

/** One call after the shared selector split and window validation. */
export interface ReadTarget {
  /** The address exactly as the model wrote it. */
  readonly uri: string
  /** The address with a recognized `:selector` removed. */
  readonly base: string
  /** The recognized suffix, including its leading colon. */
  readonly selector?: string
  readonly offset: number
  readonly limit: number
}

/** The caller's own window, before a resource selector narrows it. */
export interface ReadWindowPlan {
  /** 1-based first line: the model's own bound, never the selector's. */
  readonly offset: number
  /** Line count: the model's own bound or the default, never the selector's. */
  readonly limit: number
}

/** One numbered line of the result, as the model sees it. */
export interface ReadLine {
  readonly number: number
  readonly text: string
}

/** The native-shaped window every readable resource returns. */
export interface ReadWindow {
  readonly path: string
  readonly offset: number
  readonly lines: ReadLine[]
  readonly totalLines: number
  /**
   * Workspace the node associated with this path, when it named one. It is the
   * wire's own field, carried for the association the presentation shows; it
   * never replaces `path`, which stays the native path the node resolved.
   */
  readonly workspace?: string
}

/** A filesystem window keeps the frozen `fs.read` outcome fields. */
export interface FsReadValue extends ReadWindow {
  readonly version: string
  readonly resolved_as: ReadResolution
}

/** A text resource states what its bytes are and never invents fs metadata. */
export interface TextReadValue extends ReadWindow {
  readonly content_type: 'text/plain' | 'application/json'
}

/** A stored image, with the attachment reference the content block carries. */
export interface ImageReadValue {
  readonly path: string
  readonly image: {
    readonly attachmentId: string
    readonly mediaType: ImageMediaType
    readonly bytes: number
    readonly width: number
    readonly height: number
    readonly name?: string
    readonly originalDimensions?: { readonly width: number; readonly height: number }
  }
}

export type ReadResultValue = FsReadValue | TextReadValue | ImageReadValue

/** A result with a line window; images use the attachment renderer instead. */
export type ReadWindowValue = FsReadValue | TextReadValue

/** What one adapter call may use: the registry/link owner and the running call. */
export interface ReadContext {
  readonly deps: RemoteFsDeps
  readonly exec: ToolRunContext
  /** Per-Agent snapshots; absent means result addresses have no store. */
  readonly results?: ResultStore
}

/** Fields every plan carries, whatever the resource. */
export interface ReadPlanBase extends ReadWindowPlan {
  readonly uri: string
  readonly selector?: string
}

/** A filesystem path, with the selector kept as the node's second candidate. */
export interface FsReadPlan extends ReadPlanBase {
  readonly kind: 'fs'
  readonly node: string
  readonly workspace: string | undefined
  /** Literal path, with the selector kept separately: absolute, or workspace-relative. */
  readonly path: string
}

/** One filesystem image, selected explicitly with `:img`. */
export interface FsImageReadPlan extends ReadPlanBase {
  readonly kind: 'fs-image'
  readonly node: string
  readonly workspace: string | undefined
  /** Target-native path, exactly as the model addressed it without `:img`. */
  readonly path: string
}

export type FsResourcePlan = FsReadPlan | FsImageReadPlan

/** One exact address in the built-in documentation namespace. */
export interface DocsReadPlan extends ReadPlanBase {
  readonly kind: 'docs'
}

/** The flat global directory: what the deployment stores under `res://global`. */
export interface GlobalIndexReadPlan extends ReadPlanBase {
  readonly kind: 'global-index'
}

/** One whitelisted file in the global layer, addressed by its stored key. */
export interface GlobalFileReadPlan extends ReadPlanBase {
  readonly kind: 'global-file'
  readonly path: string
}

export type GlobalResourcePlan = GlobalIndexReadPlan | GlobalFileReadPlan

/** One node's description, served from the registry. */
export interface NodeDescriptionReadPlan extends ReadPlanBase {
  readonly kind: 'node-description'
  readonly node: string
}

/** All nodes' metadata, served from the registry. */
export interface NodeCollectionReadPlan extends ReadPlanBase {
  readonly kind: 'node-collection'
}

/** One node's metadata, served from the registry. */
export interface NodeMetaReadPlan extends ReadPlanBase {
  readonly kind: 'node-meta'
  readonly node: string
}

/** All workspaces on one node, read from that node's live registry. */
export interface WorkspaceCollectionReadPlan extends ReadPlanBase {
  readonly kind: 'workspace-collection'
  readonly node: string
}

/** One workspace descriptor, read from that node's live registry. */
export interface WorkspaceMetaReadPlan extends ReadPlanBase {
  readonly kind: 'workspace-meta'
  readonly node: string
  readonly workspace: string
}

/** A result snapshot address; the plugin-side store resolves it per Agent. */
export interface ResultReadPlan extends ReadPlanBase {
  readonly kind: 'result'
  readonly id: string
}

export type NodeReadPlan = NodeDescriptionReadPlan | NodeCollectionReadPlan | NodeMetaReadPlan

export type WorkspaceReadPlan = WorkspaceCollectionReadPlan | WorkspaceMetaReadPlan

export type ReadPlan =
  | FsReadPlan
  | FsImageReadPlan
  | DocsReadPlan
  | GlobalResourcePlan
  | NodeReadPlan
  | WorkspaceReadPlan
  | ResultReadPlan

/**
 * One resource adapter.
 *
 * `read` may be synchronous (registry/docs) or asynchronous (fs/workspace);
 * the dispatcher always awaits it. `narrow` is the render-time validator for
 * values replayed from logs and must reject anything this adapter would not
 * produce. Optional hooks let the shared renderer stay resource-agnostic.
 */
export interface ReadResource<Plan extends ReadPlan = ReadPlan> {
  /** Exact root this adapter owns, e.g. `res://node`. */
  readonly root: string
  /** Parse one address under {@link root}; undefined means "not my shape". */
  parse(target: ReadTarget): Plan | undefined
  /** Load the resource's window. */
  read(plan: Plan, context: ReadContext): ReadResultValue | Promise<ReadResultValue>
  /** Validate a value this adapter may have produced. */
  narrow(raw: JsonValue, plan: Plan): ReadResultValue | undefined
  /** Optional note appended after the native envelope. */
  note?(plan: Plan, value: ReadResultValue): string
  /** Optional note reconstructable from a replayed path alone. */
  noteForPath?(path: string): string
  /** Whether a local selector chose the window, for footer classification. */
  selected?(plan: Plan): boolean
  /** Optional copyable workspace address for filesystem association. */
  workspaceAddress?(plan: Plan, workspace: string): string | undefined
  /** Optional non-text renderer; text resources fall back to the native envelope. */
  render?(plan: Plan, value: ReadResultValue): ContentBlock[] | undefined
  /** Optional presentation metadata for a non-window result. */
  presentationMeta?(plan: Plan, value: ReadResultValue): JsonValue | undefined
}

/** The adapter map typed by kind, so each plan reaches its own reader. */
export type ReadResourceMap = {
  fs: ReadResource<FsResourcePlan>
  docs: ReadResource<DocsReadPlan>
  global: ReadResource<GlobalResourcePlan>
  node: ReadResource<NodeReadPlan>
  workspace: ReadResource<WorkspaceReadPlan>
  result: ReadResource<ResultReadPlan>
}
