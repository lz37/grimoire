import { defineTool } from '@deepseek-ai/dsh-tools'
import { ADVICE_DEADLINE_MS, ANONYMOUS_AGENT_ID, project } from 'arcanist'
import { describeError } from 'sigil'

import { asHarnessError } from '#dsh-grimoire/adapter/failure'
import { renderOutcome, toCanonical } from '#dsh-grimoire/adapter/result'
import { toDshParameters } from '#dsh-grimoire/adapter/schema'
import { dispatchEvent } from '#dsh-grimoire/host/dispatch-events'
import { captureHostToolContext } from '#dsh-grimoire/host/host-tools'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { AdviceInput, Advisory, CallContext, ToolContext, ToolSpec } from 'arcanist'

import type { CanonicalOutcome } from '#dsh-grimoire/adapter/result'

/** How the adapter builds the per-call context (access, bindings, sources). */
export type ContextFor = (call: CallContext) => ToolContext

/** A logger the adapter supplies; dsh's execution context does not carry one. */
export type AdapterLogger = (message: string) => void

/** Map the dsh execution data the core needs. */
export function toCallContext(exec: ToolRunContext, log: AdapterLogger): CallContext {
  return {
    agentId: exec.agent?.id ?? ANONYMOUS_AGENT_ID,
    agentInstance: exec.agent,
    signal: exec.signal,
    log,
  }
}

/**
 * The tools whose results may carry advice when the spec predates contracts.
 *
 * A contract states its own synchronous advisory kinds, so this table is read
 * only for a hand-written spec that carries none.
 */
const ADVISED_TOOLS: Readonly<Record<string, boolean>> = {
  workspace: true,
  write: true,
  edit: true,
}

/**
 * The synchronous advisory kinds one spec may carry.
 *
 * `undefined` means the spec predates the catalog: no declaration exists to
 * limit, and the legacy tool-name table decides eligibility. A contract always
 * answers, including with an empty set, so an async-only declaration never
 * collects synchronously.
 */
function declaredAdvice(spec: ToolSpec): ReadonlySet<string> | undefined {
  const contract = spec.contract
  if (contract === undefined) return undefined
  return new Set(
    contract.advisories
      .filter((advisory) => advisory.delivery === 'sync')
      .map((advisory) => advisory.kind),
  )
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
 *
 * The declaration is the limit: a contract carries only the sync kinds it names,
 * while a pre-catalog spec keeps the tool-name eligibility and carries every
 * collected suggestion.
 *
 * @param ctx - the context the call ran on.
 * @param spec - the tool, which decides whether advice is collected.
 * @param call - the call's agent, cancellation and budget.
 * @param log - where a provider failure is reported.
 * @returns the advisories to append, in collection order.
 */
async function collectAdvice(
  ctx: ToolContext,
  spec: ToolSpec,
  call: CallContext,
  log: AdapterLogger,
): Promise<readonly Advisory[]> {
  const seam = ctx.advice
  if (seam === undefined || seam.provider === undefined || seam.offers.length === 0) return []
  const declared = declaredAdvice(spec)
  const eligible = declared === undefined ? ADVISED_TOOLS[spec.name] : declared.size > 0
  if (!eligible) return []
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
      // oxlint-disable-next-line no-await-in-loop -- Submit the next offer to the shared provider only after this offer settles or reaches its budget.
      collected.push(...(await withinBudget(provider.collect(input), deadlineMs)))
    } catch (error) {
      log(`arcanist: cannot collect advice for ${spec.name}: ${describeError(error)}`)
    }
  }
  return declared === undefined
    ? collected
    : collected.filter((advisory) => declared.has(advisory.kind))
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
      render: (_args, value) => {
        // oxlint-disable-next-line no-unsafe-type-assertion -- dsh's JSON schema erases the canonical type produced by execute.
        return renderOutcome(value as JsonValue & CanonicalOutcome)
      },
      presentationMeta: (_args, value): JsonValue => {
        // oxlint-disable-next-line no-unsafe-type-assertion -- History is optional JSON metadata on the canonical result.
        const { history } = value as { readonly history?: JsonValue }
        return history === undefined ? {} : { history }
      },
    },
    async execute(args, exec) {
      const captured = captureHostToolContext(exec)
      try {
        const call = { ...toCallContext(exec, log), hostContext: captured.context }
        const ctx = contextFor(call)
        const produced = await spec.execute(args, ctx)
        dispatchEvent('direct', spec.name, (args as { target?: unknown }).target, args, produced)
        const outcome = project(produced)
        const advisories = await collectAdvice(ctx, spec, call, log)
        // `toCanonical` orders the advisories, so appending is the whole join:
        // the value and the content parts are untouched, and the call's own
        // suggestions keep their place ahead of the collected ones.
        const canonical = toCanonical(
          advisories.length === 0
            ? outcome
            : { ...outcome, advisories: [...outcome.advisories, ...advisories] },
        )
        // oxlint-disable-next-line no-unsafe-type-assertion -- dsh validates the JSON value; Arcanist exposes its arrays and metadata as readonly views.
        return canonical as CanonicalOutcome & JsonValue
      } catch (error) {
        throw asHarnessError(error)
      } finally {
        captured.close()
      }
    },
  })
}
