/** Adapt one core `ToolSpec` into a dsh tool definition. */
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CallContext, ToolContext, ToolSpec } from 'arcanist'
import type { JsonSchemaObject } from 'arcanist'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { renderOutcome, toCanonical, type CanonicalOutcome } from '#src/adapter/result'
import { toDshParameters } from '#src/adapter/schema'

/** How the adapter builds the per-call context (anchor, bindings, sources). */
export type RuntimeFor = (exec: ToolRunContext, call: CallContext) => ToolContext

/** A logger the adapter supplies; dsh's execution context does not carry one. */
export type AdapterLogger = (message: string) => void

/** Map the dsh execution data the core needs. */
export function toCallContext(exec: ToolRunContext, log: AdapterLogger): CallContext {
  return {
    agentId: exec.agent?.id ?? 'unknown',
    signal: exec.signal,
    log,
  }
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
      const outcome = await spec.execute(args as object, ctx)
      return toCanonical(outcome) as unknown as JsonValue
    },
  })
}
