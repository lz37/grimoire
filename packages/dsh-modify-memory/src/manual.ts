import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'

import { methods } from '#modify-memory/policy'
import { shake } from '#modify-memory/shake'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'

import type { ManualOutcome, ManualSelection } from '#modify-memory/commands'
import type { NativeCompaction } from '#modify-memory/native/index'
import type { Policy } from '#modify-memory/policy'

interface ManualContext {
  readonly ctx: Context
  readonly agent: Agent
  readonly policy: Policy
  readonly route: ModelSelection
  readonly native?: NativeCompaction
  readonly signal: AbortSignal
}

async function canSnap({ ctx, route, signal }: ManualContext): Promise<boolean> {
  if (
    !ctx.get('attachments')?.imageLimits.mediaTypes.includes('image/png') ||
    !ctx.llm.imageRequestPricing(route.provider, route.model)
  )
    return false
  const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
  return info?.inputModalities?.includes('image') === true
}

async function localRestriction({ agent, native, policy, signal }: ManualContext) {
  if (!native) return undefined
  if (policy.mode === 'strict') return 'This route requires native compaction in strict mode.'
  if ((await native.inspectWindow(agent.session, signal)).pinned)
    return 'Cannot replace an active native window with local history.'
  return undefined
}

export async function describeMethods(context: ManualContext): Promise<string> {
  const { policy, route, native } = context
  const { provider, model } = route
  const configured = methods(policy, provider, model, false).method
  const explicit = native?.supports(provider, model).explicit
  const restriction = await localRestriction(context)
  const lines = [
    `${provider}/${model} (default: ${configured})`,
    `native: ${explicit ? 'available' : 'unavailable (requires explicit native compaction)'}`,
  ]
  if (restriction) lines.push(`shake, snap, summary: unavailable. ${restriction}`)
  else {
    const summary = methods(policy, provider, model, false, 'summary').summary
    lines.push(
      'shake: available',
      `snap: ${(await canSnap(context)) ? 'available' : 'unavailable (needs priced PNG input)'}`,
      `summary: ${summary ? 'available' : 'disabled (allowSummary)'}`,
    )
  }
  return lines.join('\n')
}

/** Only the method is a one-shot override. Route permissions still come from the profile. */
export async function runManual(
  context: ManualContext,
  selection: ManualSelection,
  sourceCommandId: CommandId | undefined,
  summarize: () => Promise<CompactionResult | null>,
): Promise<ManualOutcome> {
  const { ctx, agent, native, route, policy, signal } = context
  const { session } = agent
  const { provider, model } = route
  const { method, summary } = methods(policy, provider, model, false, selection.method)
  const explicit = native?.supports(provider, model).explicit
  if (method === 'native' || (method === 'auto' && native && explicit)) {
    if (!native || !explicit)
      throw new ManualCompactionError('summary', 'Native compaction is not enabled on this route.')
    const result = await native.compactManual(agent, signal, sourceCommandId)
    return { method: 'native', result, before: result?.before, after: result?.after }
  }
  const restriction = await localRestriction(context)
  if (restriction) throw new ManualCompactionError('summary', restriction)
  if (method === 'summary' && !summary)
    throw new ManualCompactionError('summary', 'Model summaries are disabled (allowSummary).')

  const measure = () => ctx.tokenMeter.measure(session)
  const before = measure()
  const report = (actual: 'snap' | 'summary', result: CompactionResult | null): ManualOutcome => ({
    method: actual,
    result,
    before: before.totalTokens,
    after: result ? measure().totalTokens : undefined,
  })
  if (method === 'snap' || method === 'auto') {
    if (await canSnap(context)) {
      const { snap } = await import('#modify-memory/snap/index')
      const result = await snap(ctx, agent, policy, signal, {
        manual: true,
        sourceCommandId,
        goal: 0,
        ...route,
      })
      if (result && !(await ctx.sessions.flush(session)))
        throw new ManualCompactionError('persistence', 'Snap could not persist its checkpoint.')
      if (result || method === 'snap') return report('snap', result)
    } else if (method === 'snap') {
      throw new ManualCompactionError(
        'summary',
        'Snap requires a vision route with priced PNG input.',
      )
    }
  }
  if (summary) return report('summary', await summarize())

  // Shake writes replacements, not a summary checkpoint. Preserve that distinction for dsh.
  const events = await session.readEvents()
  const groups = await shake(ctx, session, events, before, policy, 'manual', 0, signal)
  if (groups && !(await ctx.sessions.flush(session)))
    throw new ManualCompactionError('persistence', 'Shake could not persist its replacements.')
  return {
    method: 'shake',
    result: null,
    groups,
    before: before.totalTokens,
    after: groups ? measure().totalTokens : undefined,
    reason: groups ? undefined : 'No safe replacements.',
  }
}
