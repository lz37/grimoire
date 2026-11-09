import type { Anchor } from '#arcanist/domain/scope'
import type { AnchorStore } from '#arcanist/domain/anchor'
import type { BindingPort, Metrics } from '#arcanist/ports/types'
import type {
  FsSource,
  GlobalSource,
  JobSource,
  LspSource,
  McpSource,
  NodeSource,
  ResultSource,
  ShellSource,
  WorkspaceSource,
} from '#arcanist/sources/types'
import type { JsonSchemaObject } from '#arcanist/tools/schema'
import type { ToolOutcome } from '#arcanist/tools/outcome'

/** Everything one call can read besides its own arguments. */
/** The id a call from outside any Agent is filed under. */
export const ANONYMOUS_AGENT_ID = 'unknown'

export interface CallContext {
  readonly agentId: string
  readonly signal: AbortSignal
  readonly deadlineMs?: number
  readonly log: (message: string) => void
}

/** The port set the adapter builds once per plugin. */
export interface Runtime {
  readonly anchors: AnchorStore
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
  readonly metrics: Metrics
}

/** One call's resolved anchor plus the runtime ports. */
export interface ToolContext extends CallContext, Runtime {
  readonly anchor: Anchor
}

/** A tool the adapter can register; no dsh types appear here. */
export interface ToolSpec<A extends object = object> {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject
  execute(args: A, ctx: ToolContext): Promise<ToolOutcome>
}
