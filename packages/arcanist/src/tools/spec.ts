import type { ToolContract } from '#arcanist/contracts/types'
import type { AgentAccess } from '#arcanist/domain/access'
import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget, Target } from '#arcanist/domain/target'
import type { TransferInput } from '#arcanist/operations/arcanegate'
import type { CodeModeInput } from '#arcanist/operations/code-mode'
import type { ReloadPort } from '#arcanist/operations/reload'
import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
import type { BindingPort, Metrics, ObservationStore } from '#arcanist/ports/types'
import type { FileRemovalEvidence } from '#arcanist/program/context'
import type { AdviceSeam } from '#arcanist/runtime/advice'
import type { ProgramBudget } from '#arcanist/runtime/budget'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { ExecutionWindow } from '#arcanist/runtime/foreground'
import type { HostTools } from '#arcanist/runtime/host-tools'
import type { Origin } from '#arcanist/runtime/result-index'
import type { JobOwner } from '#arcanist/runtime/unseen-servant'
import type {
  FsSource,
  GlobalSource,
  JobSource,
  LspSource,
  McpSource,
  NodeSource,
  ResultSource,
  ShellSource,
  WaitSource,
  WorkspaceSource,
} from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'
import type { JsonSchemaObject } from '#arcanist/tools/schema'

/**
 * Everything one call can read besides its own arguments.
 *
 * The id a call from outside any Agent is filed under.
 */
export const ANONYMOUS_AGENT_ID = 'unknown'

/**
 * The Agent identity a lease request may name.
 *
 * A call outside any Agent has no identity to hold a lease with, so the wire
 * field stays absent and the node uses its shared `anonymous` holder. Any other
 * id is the real holder of this call's lease.
 */
export function agentIdentity(agentId: string): string | undefined {
  return agentId === ANONYMOUS_AGENT_ID ? undefined : agentId
}

export interface CallContext {
  readonly hostContext?: object
  readonly execution?: ExecutionWindow
  /** A live command channel needs a dispatch fence even when it requests display output. */
  readonly bridge?: {
    readonly shellTarget?: string
    readonly budget: ProgramBudget
    readonly checkOrigin: () => void
    /** Definition access owns its evidence, not the direct or SDK file surfaces. */
    readonly files?: {
      readonly observations: ObservationStore
      readonly origin: Origin
      readonly version?: string | null
      /** Only a checked resource address may initialize its missing parent hierarchy. */
      readonly createParents?: true
      readonly removal?: FileRemovalEvidence
    }
  }
  /** Host-only. No model argument or MCP payload can opt into this branch. */
  readonly program?: {
    readonly maxBytes: number
    readonly version?: string | null
    readonly budget?: ProgramBudget
    /** A reused receiver must still address its original resource. */
    readonly pin?: (origin: Origin) => void
  }
  /** Recheck the host's captured authority before queued work can dispatch. */
  readonly checkOrigin?: () => void
  /** Recheck caller-specific delivery authority for a memory snapshot only. */
  readonly checkMemorySnapshot?: (bindings: readonly MemoryBinding[]) => void
  /** Host-only receipt of the actual registration, independent of later status reads. */
  readonly onWorkspaceOpen?: (binding: {
    readonly node: string
    readonly nodeId: string
    readonly workspace: string
    readonly root: string
    readonly registration: string
  }) => void
  readonly agentId: string
  /** Trusted host identity, distinct from the reusable Agent id. */
  readonly agentInstance?: object
  readonly signal: AbortSignal
  readonly deadlineMs?: number
  readonly log: (message: string) => void
}

/** The port set the adapter builds once per plugin. */
export interface Runtime {
  readonly reload?: ReloadPort
  readonly present?: (
    target: ResolvedTarget | undefined,
    files: Json | undefined,
  ) => Promise<Produced>
  readonly hostTools?: HostTools
  readonly transfer?: (input: TransferInput) => Promise<Produced>
  readonly controllerJobs?: JobOwner
  readonly codeMode?: (input: CodeModeInput) => Promise<Produced>
  readonly memory?: MemoryPort
  /** Authenticated identity behind an alias, including while offline. */
  readonly nodeId: (alias: string) => string | undefined
  readonly bindings: BindingPort
  readonly node: NodeSource
  readonly workspace: WorkspaceSource
  readonly fs: FsSource
  readonly mcp: McpSource
  readonly lsp: LspSource
  readonly global: GlobalSource
  readonly results: ResultSource
  readonly shell: ShellSource
  readonly job: JobSource
  readonly wait: WaitSource
  readonly metrics: Metrics
}

/**
 * One call's runtime ports.
 *
 * `advice` is the call-scoped advice seam: the sources record what succeeded
 * there, and the adapter reads it once the tool returned. It is present only
 * when the deployment mounted a provider, so a deployment without one runs
 * exactly the call it ran before the seam existed.
 */
export interface ToolContext extends CallContext, Runtime {
  readonly dispatch?: Dispatch
  /** Undefined means a managed Agent has no policy record and must fail closed. */
  readonly access: AgentAccess | undefined
  /** Persist a whole replacement, or clear when the target is omitted. */
  readonly setDefaultTarget: (target: Target | undefined) => Promise<void>
  readonly advice?: AdviceSeam
}

/** A tool the adapter can register; no dsh types appear here. */
export interface ToolSpec<A extends object = object> {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject
  /**
   * The declaration this spec was composed from, when it came from the contract
   * catalog. Hand-written specs written before the catalog omit it; the adapter
   * keeps their legacy advice eligibility.
   */
  readonly contract?: ToolContract
  execute(args: A, ctx: ToolContext): Promise<Produced>
}
