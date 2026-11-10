/** Adapt one core `ToolSpec` into a dsh tool definition. */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  ADVICE_DEADLINE_MS,
  ANONYMOUS_AGENT_ID,
  CoreError,
  project,
  type AdviceInput,
  type Advisory,
  type CallContext,
  type ToolContext,
  type ToolSpec,
} from 'arcanist'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describeError } from 'sigil'
import { renderOutcome, toCanonical, type CanonicalOutcome } from '#src/adapter/result'
import { toDshParameters } from '#src/adapter/schema'

/** How the adapter builds the per-call context (anchor, bindings, sources). */
export type ContextFor = (call: CallContext) => ToolContext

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

/** The tools whose results may carry advice. */
const ADVISED_TOOLS: Readonly<Record<string, boolean>> = {
  workspace: true,
  write: true,
  edit: true,
}

/**
 * Wait for one collection, but only for its budget.
 *
 * The provider is expected to honour the budget it is given and to stop when the
 * call's signal aborts. This is the backstop for one that does neither: a
 * suggestion that is late enough to be useless must not delay the tool whose
 * result it was going to annotate.
 */
async function withinBudget(
  work: Promise<readonly Advisory[]>,
  deadlineMs: number,
): Promise<readonly Advisory[]> {
  const expiry = Promise.withResolvers<readonly Advisory[]>()
  const timer = setTimeout(() => expiry.resolve([]), deadlineMs)
  try {
    return await Promise.race([work, expiry.promise])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Turn the facts one call recorded into the advisories its result carries.
 *
 * The provider is asked here, at the result exit, because this is where the
 * call's own facts and the canonical shape meet. It never decides the outcome: a
 * provider that throws, rejects, or overruns its budget contributes nothing, and
 * the tool's value and content are exactly what the tool produced. A call with no
 * recorded offer, a tool whose result never carries advice, and a deployment that
 * mounted no provider all ask nothing at all.
 * @param ctx - the context the call ran on.
 * @param tool - the tool name, which decides whether advice is collected.
 * @param call - the call's agent, cancellation and budget.
 * @param log - where a provider failure is reported.
 * @returns the advisories to append, in collection order.
 */
async function collectAdvice(
  ctx: ToolContext,
  tool: string,
  call: CallContext,
  log: AdapterLogger,
): Promise<readonly Advisory[]> {
  const seam = ctx.advice
  if (seam === undefined || seam.provider === undefined || seam.offers.length === 0) return []
  if (!ADVISED_TOOLS[tool]) return []
  const provider = seam.provider
  const deadlineMs = call.deadlineMs ?? ADVICE_DEADLINE_MS
  const collected: Advisory[] = []
  for (const offer of seam.offers) {
    const input: AdviceInput = {
      ...offer,
      agentId: call.agentId,
      signal: call.signal,
      deadlineMs,
    }
    try {
      collected.push(...(await withinBudget(provider.collect(input), deadlineMs)))
    } catch (error) {
      log(`arcanist: cannot collect advice for ${tool}: ${describeError(error)}`)
    }
  }
  return collected
}

/** Register one core tool as a dsh tool. */
export function toDshTool(
  spec: ToolSpec,
  contextFor: ContextFor,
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
      const ctx = contextFor(call)
      try {
        const produced = await spec.execute(args as object, ctx)
        const outcome = project(produced)
        const advisories = await collectAdvice(ctx, spec.name, call, log)
        // `toCanonical` orders the advisories, so appending is the whole join:
        // the value, the content parts and the empty starting list are untouched.
        return toCanonical(
          advisories.length === 0
            ? outcome
            : { ...outcome, advisories: [...outcome.advisories, ...advisories] },
        ) as unknown as JsonValue
      } catch (error) {
        throw asHarnessError(error)
      }
    },
  })
}
