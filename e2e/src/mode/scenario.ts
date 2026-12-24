import type { DshEvent, ToolRow } from '../harness/events.ts'
import type { ScriptCall } from '../harness/scripted.ts'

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

/**
 * What a scenario is: one scripted model turn, the stack it runs on, and the
 * assertions over what came back.
 */
export interface Scenario {
  readonly id: string
  readonly task: string
  readonly nodes: readonly NodeKey[]
  /** Runs against a no-plugin profile instead of the headless one. */
  readonly standard?: boolean
  readonly steps: readonly Step[]
  /** A separately scripted child; parent and child requests can interleave. */
  readonly child?: { readonly task: string; readonly steps: readonly Step[] }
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
