/**
 * The ports and public shape of the arcanist runtime composition.
 *
 * Everything here is independent of dsh: an RPC transport, a registry
 * projection, the global layer, result snapshots, images, a clock, metrics, and
 * two optional seams the host may implement — advice for what a successful call
 * did, and the context one workspace open pushes. The composition turns one call
 * into a complete `ToolContext`.
 */
import type { AnchorStore } from '#arcanist/domain/anchor'
import type { ObservationStore } from '#arcanist/ports/types'
import type { AdviceProvider } from '#arcanist/runtime/advice'
import type { CallContext, ToolContext } from '#arcanist/tools/spec'
import type {
  Clock,
  GlobalStorePort,
  ImagePort,
  Metrics,
  NodeRegistryPort,
  ResultStorePort,
  RpcPort,
} from '#arcanist/ports/types'
import type { FanoutOptions } from '#arcanist/runtime/fanout'

/** Optional context push applied to one successful workspace open. */
export interface PushPort {
  deliver(input: {
    readonly agentId: string
    readonly node: string
    readonly workspace: string
    readonly signal?: AbortSignal
  }): Promise<string | undefined>
}

/** Everything the core runtime is built from. */
export interface RuntimePorts {
  /** The transport; routing and link policy stay outside the core. */
  readonly rpc: RpcPort
  /** Registry projection used for online-node enumeration. */
  readonly registry: NodeRegistryPort
  /** Global-layer storage. */
  readonly global: GlobalStorePort
  /** Per-Agent result snapshots. */
  readonly results: ResultStorePort
  /** Image bytes plus the deployment's attachment store. */
  readonly image: ImagePort
  /** Time source for deterministic tests. */
  readonly clock: Clock
  /** Tool timing. */
  readonly metrics: Metrics
  /** Optional advice for the facts a successful call offers. */
  readonly advice?: AdviceProvider
  /** Optional `workspace open` context push. */
  readonly push?: PushPort
}

/** Deployment choices that do not belong in a tool schema. */
export interface ArcanistOptions {
  /** Per-method request budgets; omitted uses the core table. */
  readonly deadlines?: Readonly<Record<string, number>>
  /** Cross-workspace discovery bounds. */
  readonly fanout?: FanoutOptions
}

/** Build one call's complete tool context from the call's own facts. */
export type ContextFor = (call: CallContext) => ToolContext

/** The process-wide core: anchors, observations, and the per-call factory. */
export interface Arcanist {
  readonly anchors: AnchorStore
  readonly observations: ObservationStore
  readonly contextFor: ContextFor
  /** Drop workspace listings that came from one replaced node identity. */
  forgetNodeId(nodeId: string): void
}
