import type { AgentAccessStore } from '#arcanist/domain/access'
import type { WorkspaceLocation } from '#arcanist/domain/target'
import type { ObservationStore } from '#arcanist/ports/types'
import type {
  Clock,
  GlobalStorePort,
  HostMcpPort,
  HostResultPort,
  ImagePort,
  Metrics,
  NodeRegistryPort,
  RpcPort,
} from '#arcanist/ports/types'
import type { AdviceProvider } from '#arcanist/runtime/advice'
import type { FanoutOptions } from '#arcanist/runtime/fanout'
import type { WaitSource } from '#arcanist/sources/types'
import type { ContractStages } from '#arcanist/tools/pipeline'
import type { CallContext, ToolContext, ToolSpec } from '#arcanist/tools/spec'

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
  /** Agent target policies and durable defaults. */
  readonly access: AgentAccessStore
  /** The transport; routing and link policy stay outside the core. */
  readonly rpc: RpcPort
  /** Registry projection used for online-node enumeration. */
  readonly registry: NodeRegistryPort
  /** Global-layer storage. */
  readonly global: GlobalStorePort
  /**
   * Host-owned execution results, when this deployment mounted a provider.
   *
   * Absent means the `global` target of `result_read` / `result_ls` refuses
   * rather than reading a node or a global file: the two stores never stand in
   * for each other.
   */
  readonly hostResults?: HostResultPort
  /**
   * The host plane's own MCP servers, when this deployment mounted them.
   *
   * Absent means a `global` `mcp_ls` / `mcp_tool_call` refuses `mcp_unavailable`
   * rather than addressing a node: the host plane and the node plane never stand
   * in for each other.
   */
  readonly hostMcp?: HostMcpPort
  /** Image bytes plus the deployment's attachment store. */
  readonly image: ImagePort
  /**
   * Waiting for jobs and subagents.
   *
   * The host adapter implements this port: it resolves nothing itself — the
   * core already authorized every reference — but groups the references per
   * node, merges node waits with its subagent ledger, and reports what was
   * pending when a budget or interruption ended the wait.
   */
  readonly wait: WaitSource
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

/** The process-wide core: access, observations, and the per-call factory. */
export interface Arcanist {
  readonly access: AgentAccessStore
  readonly targetStages: ContractStages
  readonly observations: ObservationStore
  /** The 40 arcanist-owned contract tools; the host adds the subagent wrapper. */
  readonly toolSpecs: readonly ToolSpec[]
  readonly contextFor: ContextFor
  /** Drop workspace listings that came from one replaced node identity. */
  forgetNodeId(nodeId: string): void
  /** Drop one workspace a confirmed release removed, without touching a sibling. */
  forgetWorkspace(nodeId: string, name: string): void
  /** A notice may only use a unique binding reported by its authenticated node. */
  locateWorkspace(name: string, expectedNodeId?: string): WorkspaceLocation
}
