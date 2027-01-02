import type { DshEvent, ToolRow } from '../harness/events.ts'
import type { ScriptBranch, ScriptCall } from '../harness/scripted.ts'

/** One assertion: the outcome, and the line printed when it fails. */
export type Check = readonly [ok: boolean, detail: string]

/** One scripted model step, consumed in order by the loopback stub. */
export interface Step {
  readonly tool?: string
  readonly text?: string
  readonly delay_ms?: number
  readonly args?: Record<string, unknown> | '$FINISHED_JOB'
  /** Several flat tool_calls in one assistant message. */
  readonly calls?: readonly ScriptCall[]
  /** Name of a trusted transform loaded by harness code; never code from this JSON. */
  readonly transform?: string
  readonly input?: unknown
  /** Sticky phase for request accounting: solve, review or feedback. */
  readonly phase?: string
}

export type NodeKey = 'a' | 'b'

/** One entry of the trusted set, keyed by alias. */
export type NodeKeys = Readonly<Record<string, string>>

/** Everything a run of one scenario produced. */
export interface ScenarioInput {
  readonly events: readonly DshEvent[]
  readonly rows: readonly ToolRow[]
  /** The value `during` returned, when the scenario has one. */
  readonly during: Record<string, unknown> | undefined
  readonly traceDir: string
  readonly logDir: string
  readonly scenarioFile: string
  readonly text: string
}

export interface JointOptions {
  /** Permit explicit Scribe storage selection for this scenario. */
  readonly scribe?: boolean
  /** Operator-selected executable for workspace direnv activation. */
  readonly direnvBin?: string
  /** Environment passed only to this scenario's weaved node process. */
  readonly nodeEnv?: (logDir: string) => Readonly<Record<string, string>>
  /** TOML appended to the node config, such as node-resident MCP servers. */
  readonly nodeConfigAppend?: string
}

export interface ScenarioTurn {
  readonly prompt: string
  readonly fresh?: true
  readonly compact?: true
  /** Reboot dsh, either resuming the SDK session or starting a new one. */
  readonly restart?: 'resume' | 'fresh'
  /** At a process restart, provision a new trusted identity under this node's old alias. */
  readonly replaceNode?: NodeKey
}

/**
 * What a scenario is: a scripted conversation, the stack it runs on, and the
 * assertions over what came back.
 */
export interface Scenario {
  readonly id: string
  readonly task: string
  readonly nodes: readonly NodeKey[]
  /** Runs against a no-plugin profile instead of the headless one. */
  readonly standard?: boolean
  readonly steps: readonly Step[]
  /** Separately scripted delegated tasks; requests can interleave at any depth. */
  readonly child?: ScriptBranch | readonly ScriptBranch[]
  /** Scenario-specific memory setting, in a fresh dsh home. */
  readonly memory?: { readonly enabled?: boolean }
  /** Additional SDK prompts after the opening task; omitted for one-shot headless runs. */
  readonly turns?: readonly ScenarioTurn[]
  /** Joint workflow settings that never apply to other scenarios. */
  readonly joint?: JointOptions
  /** Opt-in prompt: forward only after the deterministic setup steps are consumed. */
  readonly live?: string
  /** Trusted scripted provider transform module, resolved by the harness. */
  readonly transforms?: string
  /** Add scenario-specific files after the common workspace fixtures. */
  prepare?(logDir: string): void
  /**
   * A hook for a scenario that has to touch the live link itself (a raw
   * WebSocket probe, say): the server is up, every node is authenticated, and
   * the model's turn has not finished yet.
   */
  during?(input: { readonly logDir: string }): Promise<Record<string, unknown>>
  check(input: ScenarioInput): Check[] | Promise<Check[]>
}
