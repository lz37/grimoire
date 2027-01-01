import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'

import type { Context } from '@deepseek-ai/cordis'

import type * as Archive from '#modify-memory/archive'
import type * as Engine from '#modify-memory/index'
import type * as Policy from '#modify-memory/policy'
import type * as Snap from '#modify-memory/snap/index'

export const name = 'continuity-measure'
export const inject = [
  'llm',
  'tokenMeter',
  'sessions',
  'sessionProjections',
  'tools',
  'attachments',
]

interface Config {
  arm: 'baseline' | 'prune' | 'shake' | 'snap' | 'summary' | 'no-gain'
  bodyPath: string
  resultPath: string
  probePrompt: string
}

/** Operator-only extension. Resolve the plugin's own aliases to source, not a stale build. */
export async function apply(
  ctx: Context,
  { arm, bodyPath, resultPath, probePrompt }: Config,
): Promise<void> {
  const source = new URL('../src/', import.meta.url)
  const prefix = '#modify-memory/'
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(
        context.parentURL?.startsWith(source.href) && specifier.startsWith(prefix)
          ? new URL(`${specifier.slice(prefix.length)}.ts`, source).href
          : specifier,
        context,
      )
    },
  })
  ctx.effect(function* () {
    yield () => hook.deregister()
  }, 'measurement source resolver')
  // Import only after installing the source resolver; eager imports would load lib/.
  const [{ default: ModifyMemory }, { historyPage }, { snap }, { parsePolicy }]: [
    typeof Engine,
    typeof Archive,
    typeof Snap,
    typeof Policy,
  ] = await Promise.all([
    import(new URL('index.ts', source).href),
    import(new URL('archive.ts', source).href),
    import(new URL('snap/index.ts', source).href),
    import(new URL('policy.ts', source).href),
  ])
  const body = await readFile(bodyPath, 'utf8')
  for (const name of ['measure_transient', 'measure_payload']) {
    ctx.tools.register(
      defineTool({
        name,
        host: 'independent',
        description: 'Return the fixed synthetic continuity fixture.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: async () => body,
      }),
    )
  }

  // Mount even for the no-op baseline so the wire tool catalog is identical.
  await ctx
    .plugin(ModifyMemory, {
      auto: false,
      method:
        arm === 'summary' ? 'summary' : arm === 'snap' || arm === 'no-gain' ? 'snap' : 'shake',
      allowSummary: arm === 'summary',
      summaryTokens: 512,
      maxResultTokens: 256,
      ...(arm === 'shake'
        ? { trigger: 0.1, target: 0.08, coldTarget: 0.06 }
        : arm === 'snap' || arm === 'summary'
          ? { trigger: 0.3, target: 0.26, coldTarget: 0.18 }
          : {}),
      classify: ({ name }) => (name === 'measure_transient' ? { disposable: true } : undefined),
    })
    .await()

  let summaryInputEstimate: number | null = null
  ctx.on('llm/stream', (options, next) => {
    if (options.purpose === 'compaction') {
      summaryInputEstimate = options.messages.reduce((total, message) => {
        // A request-only user block has no durable message identity; the estimator uses its content.
        const input =
          message.role === 'user' && message.id === undefined
            ? createUserMessage({ content: message.content, source: { kind: 'user' } })
            : message
        return total + ctx.tokenMeter.estimateMessage(input)
      }, 0)
    }
    return next()
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const decision = await next()
    if (
      decision.kind !== 'enter' ||
      !decision.messages.some(
        (message) =>
          message.source.kind === 'user' &&
          message.content.some((block) => block.type === 'text' && block.text === probePrompt),
      )
    )
      return decision
    const { session } = agent
    const original = await session.readEvents()
    const toolResults = original.filter((e) => e.type === 'tool/result' && e.surfaceOp === 'append')
    assert.equal(toolResults.length, 2, 'Expected two settled fixture results')
    const before = ctx.tokenMeter.measure(session)
    assert.equal(
      before.baseline.kind,
      'estimated',
      'Probe must not use scripted usage as an anchor',
    )
    const start = performance.now()
    if (arm === 'no-gain') {
      const result = await snap(ctx, agent, parsePolicy({}), signal, {
        ...modelSelection,
        manual: false,
        goal: 0,
      })
      assert.equal(result, null, 'Tiny fixture should not yield net visual savings')
    } else if (arm !== 'baseline') {
      const compaction = ctx.get('compaction')
      assert(compaction, 'Missing the source ModifyMemory service')
      await compaction.compactIfNeeded(agent, 'pressure', signal)
    }
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100
    const after = ctx.tokenMeter.measure(session)
    assert.equal(after.baseline.kind, 'estimated')
    const appended = await session.readEvents(before.logRevision)
    const replacements = appended.filter((e) => e.type === 'compaction/prune').length
    const checkpoints = appended.filter((e) => e.type === 'compaction/end').length
    const images = session
      .deriveMessages()
      .flatMap(({ content }) => content.filter((b) => b.type === 'image'))
    const price = ctx.llm
      .imageRequestPricing(modelSelection.provider, modelSelection.model)
      ?.priceImages(images)
    if (arm === 'snap') assert(images.length > 0 && price?.length === images.length)
    const stored = []
    for (const { attachment } of images) {
      // Read the real store: it can normalize Snap's rendered PNG before persistence.
      const { ref, data } = await ctx.attachments.readImage(attachment, signal)
      stored.push({
        mediaType: ref.mediaType,
        bytes: data.byteLength,
        width: ref.width,
        height: ref.height,
      })
    }

    assert.equal(replacements, arm === 'prune' ? 1 : arm === 'shake' ? 2 : 0)
    assert.equal(checkpoints, arm === 'snap' || arm === 'summary' ? 1 : 0)
    const noGainGuard = arm === 'no-gain' ? before.logRevision === after.logRevision : null
    if (arm === 'no-gain' || arm === 'baseline') {
      assert.equal(before.logRevision, after.logRevision)
      assert.equal(before.totalTokens, after.totalTokens)
    } else {
      assert(after.totalTokens < before.totalTokens, 'Expected net token savings')
    }
    const firstChange = before.nodes.findIndex((node, i) => node.seq !== after.nodes[i]?.seq)
    const commonSurfacePrefixNodes = firstChange < 0 ? before.nodes.length : firstChange

    const lookupStart = performance.now()
    let lookupPages = 0
    let lookupBytes = 0
    for (const { seq } of toolResults) {
      let offset = 0
      while (true) {
        const page = await historyPage(session, seq, offset)
        const next = /\nNext: read_history\(\{"seq":\d+,"offset":(\d+)\}\)$/u.exec(page)
        const visible = next ? page.slice(0, next.index) : page
        const end = offset + visible.length
        assert(visible === body.slice(offset, end), 'Historical body changed')
        lookupPages++
        lookupBytes += Buffer.byteLength(visible)
        if (!next) {
          assert.equal(end, body.length)
          break
        }
        assert(end > offset && end < body.length && end === Number(next[1]))
        offset = end
      }
    }
    const lookupMs = Math.round((performance.now() - lookupStart) * 100) / 100
    const report = {
      elapsedMs,
      estimatedTokens: {
        before: before.totalTokens,
        after: after.totalTokens,
        summaryInputMessages: summaryInputEstimate,
      },
      replacements,
      checkpoints,
      commonSurfacePrefixNodes,
      originalSurfaceNodes: before.nodes.length,
      noGainGuard,
      archiveLookup: { lookupBytes, lookupPages, lookupMs },
      images: {
        stored,
        estimatedVisualTokens: price?.reduce((tokens, row) => tokens + row.visualTokens, 0) ?? 0,
      },
    }
    await writeFile(resultPath, JSON.stringify(report), { mode: 0o600 })
    return decision
  })
}
