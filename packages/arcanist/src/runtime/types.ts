import type { RequestBinding, SigilLink } from 'sigil'

import type { AgentAccessStore } from '#arcanist/domain/access'
import type { Scope } from '#arcanist/domain/scope'
import type { WorkspaceLocation } from '#arcanist/domain/target'
import type { CodeModeInput } from '#arcanist/operations/code-mode'
import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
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
import type { TransferLink } from '#arcanist/runtime/arcanegate'
import type { FanoutOptions } from '#arcanist/runtime/fanout'
import type { HostTools } from '#arcanist/runtime/host-tools'
import type { Presentations } from '#arcanist/runtime/present'
import type { ResultFacts, ResultIndexStore } from '#arcanist/runtime/result-index'
import type { JobNotification } from '#arcanist/runtime/unseen-servant'
import type { ProgramResultPublication } from '#arcanist/sources/result'
import type { ShellChannel } from '#arcanist/sources/shell'
import type { WaitSource } from '#arcanist/sources/types'
import type { ContractStages } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext, ToolContext, ToolSpec } from '#arcanist/tools/spec'

/** Optional context push applied to one successful workspace open. */
export interface PushPort {
  deliver(input: {
    readonly agentId: string
    readonly node: string
    readonly workspace: string
    readonly binding?: RequestBinding
    readonly beforeSend?: () => void
    readonly signal?: AbortSignal
  }): Promise<string | undefined>
}

/** A single authenticated admission; a replacement is a different link. */
export type ShellLink = Pick<SigilLink, 'generation' | 'request' | 'supports' | 'lifetime'>

/** Everything the core runtime is built from. */
export interface RuntimePorts {
  readonly canPresent?: (call: CallContext) => boolean
  readonly hostTools?: HostTools
  readonly kernelTimeoutMs?: number
  readonly jobFinished?: JobNotification
  readonly reloadNotice?: (owner: string, instance: object, text: string) => boolean
  readonly sameTree?: (left: string, right: string) => boolean
  readonly transferLink?: (nodeId: string) => TransferLink | undefined
  /**
   * Hold a new Agent-attributed direct-link use behind a release this host
   * still owes the node. `node` is the registry alias.
   */
  readonly beforeAgentUse?: (
    agent: string,
    node: string,
    signal: AbortSignal,
  ) => Promise<void> | undefined
  readonly publishOutput?: (
    call: CallContext,
    body: string,
    inlineBytes?: number,
  ) => ProgramResultPublication | undefined
  readonly codeMode?: (call: CallContext, input: CodeModeInput) => Promise<Produced>
  readonly shellCommands?: (
    call: CallContext,
    scope: Scope,
    background: boolean,
  ) => Promise<ShellChannel | undefined>
  readonly shellLink?: (nodeId: string) => ShellLink | undefined
  /** Long-term memory runtime composed with the host's trusted facts. */
  readonly memory?: MemoryPort
  /** Agent target policies and durable defaults. */
  readonly access: AgentAccessStore
  /** The transport; routing and link policy stay outside the core. */
  readonly rpc: RpcPort
  /** Registry projection used for online-node enumeration. */
  readonly registry: NodeRegistryPort
  /** Global-layer storage. */
  readonly global: GlobalStorePort
  /** Host-owned bodies for global producers, never a fallback for nodes. */
  readonly hostResults?: HostResultPort
  /** A durable index; null signals an unavailable deployment, omission is in-memory. */
  readonly resultIndex?: ResultIndexStore | null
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
  /** Node requests, child status and incoming messages for the core wait coordinator. */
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
  readonly presentations: Presentations
  readonly access: AgentAccessStore
  readonly targetStages: ContractStages
  readonly observations: ObservationStore
  /** Arcanist-owned contract tools; the host adds the subagent wrapper. */
  readonly toolSpecs: readonly ToolSpec[]
  readonly contextFor: ContextFor
  /** Start or retire shell authority for the current host Agent incarnation. */
  claimShellAgent(agentId: string, instance: object): void
  releaseShellAgent(agentId: string, instance?: object): void
  disposeShellAgents(): void
  /**
   * One Agent incarnation's retained resource usage is confirmed removed.
   *
   * Re-evaluates pending reload proposals for that Agent: an old incarnation
   * is no longer reply-eligible, and a live incarnation is only re-previewed.
   * Safe to call repeatedly or after the proposal is gone.
   */
  releaseConfirmed(agentId: string, instance?: object): void
  /** Physically bound, authorized candidates before project identity verification. */
  memoryTargets(agentId: string): MemoryBinding[]
  /** Revalidate an already captured target without redirecting an in-flight operation. */
  checkMemory(agentId: string, binding: MemoryBinding): void
  /** Register only bodies produced by the trusted host for this Agent. */
  registerProgramResult(agent: string, id: string, facts: ResultFacts): string | undefined
  /** Revalidate the owner's stored address without reading or touching the body. */
  canReuseProgramResult(agent: string, path: string): boolean
  /** A completion updates a previously admitted job; it cannot mint a new address. */
  finishJob(
    agent: string,
    node: string,
    nodeId: string,
    job: {
      readonly id: string
      readonly lines: number
      readonly bytes: number
      readonly completed_ms?: number
    },
    workspace?: {
      readonly name: string
      readonly root: string | undefined
      readonly registration?: string
    },
  ): Promise<string | undefined>
  /** Drop workspace listings that came from one replaced node identity. */
  forgetNodeId(nodeId: string): void
  /**
   * Drop one workspace a confirmed release removed, without touching a sibling.
   * The registration token fences it from a reopened replacement; absent means
   * fail safe and keep the mirrored entry.
   */
  forgetWorkspace(nodeId: string, name: string, registration?: string): void
  /** A notice may only use a unique binding reported by its authenticated node. */
  locateWorkspace(name: string, expectedNodeId?: string): WorkspaceLocation
}
