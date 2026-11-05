/** Adapt one core `ToolSpec` into a dsh tool definition. */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { CoreError } from 'arcanist'
import type { CallContext, ToolContext, ToolSpec } from 'arcanist'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { renderOutcome, toCanonical, type CanonicalOutcome } from '#src/adapter/result'
import { toDshParameters } from '#src/adapter/schema'

/**
 * The id a call from outside any Agent is filed under.
 *
 * Anchors, snapshots, and audit labels are per Agent, so a call with no Agent
 * still needs one name rather than a scattered `undefined`: it reads as
 * "anonymous" here and in the one anchor row it can resolve.
 */
export const ANONYMOUS_AGENT_ID = 'unknown'

/** How the adapter builds the per-call context (anchor, bindings, sources). */
export type RuntimeFor = (exec: ToolRunContext, call: CallContext) => ToolContext

/** A logger the adapter supplies; dsh's execution context does not carry one. */
export type AdapterLogger = (message: string) => void

/** Map the dsh execution data the core needs. */
export function toCallContext(exec: ToolRunContext, log: AdapterLogger): CallContext {
  return {
    agentId: exec.agent?.id ?? ANONYMOUS_AGENT_ID,
    signal: exec.signal,
    log,
  }
}

/**
 * Retag one core failure as the dsh failure the registry routes on.
 *
 * A `CoreError` is an ordinary `Error` with a wire-stable `code` and structured
 * `data`, because the core must run without dsh. dsh reports a failure's code
 * only for a `HarnessError`, so this is the crossing: the code survives verbatim
 * and the structured half lands in the model-visible message, which is where a
 * repair hint like the candidate nodes of `ws_ambiguous` has to be. Every other
 * thrown value passes through untouched — the ports already raise
 * `HarnessError` or `SigilError` for what they decide, and the registration
 * boundary retags the latter.
 */
function asHarnessError(error: unknown): unknown {
  if (!(error instanceof CoreError)) return error
  const detail = error.data === undefined ? '' : ` (${JSON.stringify(error.data)})`
  // The code is part of the model-facing text, not only of the error object: the
  // workflow section tells the model how to repair `node_required`,
  // `ws_ambiguous` and `ws_unknown`, and a result that spelled none of them would
  // make that guidance unusable. Node-reported failures already read this way.
  return new HarnessError(`${error.code}: ${error.message}${detail}`, error.code, {
    cause: error,
  })
}

/** Register one core tool as a dsh tool. */
export function toDshTool(
  spec: ToolSpec,
  runtimeFor: RuntimeFor,
  log: AdapterLogger,
): ToolDefinition {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: toDshParameters(spec.parameters),
    output: {
      schema: { type: 'json' },
      render: (_args, value) => renderOutcome(value as unknown as CanonicalOutcome),
    },
    async execute(args, exec) {
      const call = toCallContext(exec, log)
      const ctx = runtimeFor(exec, call)
      try {
        const outcome = await spec.execute(args as object, ctx)
        return toCanonical(outcome) as unknown as JsonValue
      } catch (error) {
        throw asHarnessError(error)
      }
    },
  })
}
