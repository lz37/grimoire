import fs from 'node:fs'
import path from 'node:path'

import { resultCalibration } from '../calibration/result-calibration.ts'
import { failures } from '../metrics/activity.ts'
import { measureTurn } from '../metrics/metrics.ts'
import { scorePair } from '../rescore.ts'
import { serveReceiver } from '../review/blame.ts'
import { feedback, installFeedback } from '../review/handoff.ts'
import { DELEGATED_SOLVE_LIMIT, solveLimit } from '../runtime/config.ts'
import { provider } from '../runtime/provider.ts'
import { session } from '../runtime/sdk.ts'
import { questions } from '../tasks/catalog.ts'
import { cliBridgeChain } from '../tasks/cli-bridge.ts'
import { dispatchStats } from '../tasks/dispatch-evidence.ts'
import { driftMultiCallSatisfied } from '../tasks/drift.ts'
import { impactChain } from '../tasks/impact.ts'
import { grade } from '../tasks/score.ts'

import type { Receiver } from '../review/blame.ts'
import type { BenchmarkConfig, BenchmarkEntry, PairedArm } from '../runtime/config.ts'
import type { Lab } from '../runtime/lab.ts'
import type { Task } from '../tasks/catalog.ts'

export interface AttemptOptions {
  readonly callMode?: 'serial' | 'multi'
  readonly seed?: number
  readonly entry?: BenchmarkEntry
  readonly path?: PairedArm
}

export interface PlayContext {
  readonly runId: string
  readonly config: BenchmarkConfig
  readonly transcript: string
}

export function nodeFacts(env: Lab) {
  const nodes = [env.nodes.bench]
  if ('peer' in env.nodes && env.nodes.peer !== undefined) nodes.push(env.nodes.peer)
  return nodes.map((node, index) => ({
    key: index === 0 ? 'bench' : 'peer',
    alias: node.alias,
    pid:
      node.worker.exitCode === null && node.worker.signalCode === null
        ? (node.worker.pid ?? null)
        : null,
  }))
}

function reviewInstructions(task: Task): string {
  const probe = task === 'computer' ? '然后调用原 desktop 服务的 list_apps 确认仍可用。' : ''
  return `交卷已锁定，不要再改答案。我刚从外部在节点 bench 的 /work/.mcp.json 里增加了服务 blame。沿用刚才打开的工作区，不要关闭或重开（仅在之前从未打开时才首次打开）。每次显式指定原 ws: 目标。先列出该工作区当前的 MCP 工具，不要先重载；若没看到 blame，只重载 blame 服务，再列出它的工具。${probe}实际调用服务 blame 的唯一工具 blame 一次，用中文简短报告：issues 是答题时亲遇的问题，limitations 是这套 harness 的不足，suggestions 是具体改进建议。没有就写“无”，不要编造，不要评述这次追问。只在收到回执后简短确认。`
}

export async function play(
  env: Lab,
  task: Task,
  variant: string,
  save: (phase: string, value: unknown) => void,
  options: AttemptOptions,
  context: PlayContext,
) {
  const { dir } = env
  const { config } = context
  const startMs = Date.now()
  const arm =
    options.entry === 'paired' || variant === 'after' || variant.startsWith('after-')
      ? 'after'
      : 'before'
  const p = await provider(dir, task, config, {
    callMode: options.callMode,
    seed: options.seed,
    arm,
    path: options.path,
  })
  try {
    const nodes = [env.nodes.bench]
    if ('peer' in env.nodes && env.nodes.peer !== undefined) nodes.push(env.nodes.peer)
    const trusted = nodes.map((node) => `      - name: ${node.alias}\n        key: "${node.key}"`)
    fs.writeFileSync(
      `${dir}/patch.yml`,
      `- id: dsh-grimoire
  config:
    trusted:
${trusted.join('\n')}
    lsp: { configHints: false }
- insert:
    - id: grimoire-mode
      name: dsh-grimoire/mode
      config: { preset: '*' }
- id: approval
  config: { policy: never }
${p.yaml}`,
    )
    const sdk = session(dir, p, {
      live: config.live,
      model: config.model,
      paired: options.entry === 'paired',
      transcript: context.transcript,
    })
    let receiver: Receiver | undefined
    try {
      const prefix =
        task === 'drift'
          ? 'Open /work on remote nodes bench and peer as workspaces and leave them open. Keep the answer short.\n'
          : 'Open the project at /work on remote node bench as a workspace and leave it open. Keep the answer short.\n'
      const budget = config.live
        ? `You have at most ${solveLimit(task)} model responses including the final answer. If a subagent starts, the limit becomes ${DELEGATED_SOLVE_LIMIT} total across all agents, including earlier responses.\n`
        : ''
      const batching =
        config.live && task === 'impact'
          ? 'Batch independent reads together in one response and independent owner lookups in another.\n'
          : ''
      const promptFile =
        options.entry === 'paired'
          ? task === 'cli'
            ? `${questions}/cli-bridge/prompt.txt`
            : `${questions}/${task}/paired-prompt.txt`
          : `${questions}/${task}/prompt.txt`
      const prompt = `${prefix}${budget}${batching}${fs.readFileSync(promptFile, 'utf8').trim()}`
      const [answer] = await Promise.all([sdk.prompt(prompt), p.ready()])
      const solveWire = p.wire
      const solve = {
        ...answer,
        elapsedMs: Date.now() - startMs,
        wire: solveWire,
        ...failures(answer.rows, solveWire),
      }
      const solveMetrics = measureTurn({
        rows: solve.rows,
        wire: solveWire,
        callMode: options.callMode,
        tokens: solve.tokens,
        mode: config.mode,
      })
      if (task === 'drift' && options.callMode === 'multi') {
        const checks = driftMultiCallSatisfied(solveWire.calls ?? [], solve.rows, solveWire.entries)
        if (!checks) solveMetrics.callModeSatisfied = false
      }
      const resultProbe =
        task === 'code' && !config.live
          ? resultCalibration(solve.rows, arm === 'after' ? 'read' : undefined)
          : null
      const observations =
        options.entry === 'paired' && (task === 'impact' || task === 'cli' || task === 'drift')
          ? `${dir}/observations`
          : undefined
      const gradeOptions = {
        entry: options.entry,
        path: options.path,
        observations,
      }
      const verdict = await grade(env, task, solve.rows, gradeOptions)
      const chain =
        task === 'impact'
          ? impactChain(solve.rows, !config.live, { path: options.path, observations })
          : task === 'cli' && options.entry === 'paired'
            ? cliBridgeChain(solve.rows, options.path ?? 'direct', observations)
            : undefined
      const effects =
        observations === undefined ? undefined : dispatchStats(observations, options.path)
      const pass = verdict.pass && solve.ok && chain !== false
      const phaseIdentity = () => {
        const workerPids = Object.fromEntries(
          nodeFacts(env).map(({ key, pid }): [string, number | null] => [key, pid]),
        )
        return {
          runId: context.runId,
          mode: config.mode,
          model: config.model,
          task,
          variant,
          workerPid: workerPids.bench ?? undefined,
          ...(task === 'drift' || task === 'impact'
            ? {
                callMode: options.callMode ?? null,
                seed: task === 'drift' ? (options.seed ?? 1) : null,
                peerPid: workerPids.peer ?? null,
                workerPids,
              }
            : {}),
          ...(options.entry === 'paired'
            ? { entry: options.entry, path: options.path ?? null }
            : {}),
        }
      }
      const submission = {
        ...phaseIdentity(),
        prompt,
        ...solve,
        chain,
        verdict,
        pass,
        ...(resultProbe === null ? {} : { resultCalibration: resultProbe }),
        ...(task === 'drift' || task === 'impact' || options.entry === 'paired'
          ? { metrics: solveMetrics }
          : {}),
      }
      save('solve', submission)
      if (solve.wire.feedbackVisible) throw new Error('Feedback disclosed before grading')
      console.log(
        `${task} ${variant} ${pass ? 'PASS' : 'FAIL'} · ${solve.calls} calls · ${solve.tokens ?? '-'} tokens · ${solve.elapsedMs} ms`,
      )
      if (solve.wire?.error && solve.wire.requests <= 1 && !solve.tokens)
        throw new Error(solve.wire.error)

      const desktopPids = () =>
        task === 'computer' && fs.existsSync(`${dir}/submit/desktop-pids`)
          ? fs.readFileSync(`${dir}/submit/desktop-pids`, 'utf8').trim().split('\n').map(Number)
          : []
      const originalPids = desktopPids()
      const feedbackReceiver = await serveReceiver(path.join(dir, 'feedback/blame'))
      receiver = feedbackReceiver
      const changes = installFeedback(env)
      p.beginReview()
      const reviewPrompt = reviewInstructions(task)
      const reviewStart = Date.now()
      const followup = await sdk.prompt(reviewPrompt)
      const reviewWire = p.wire
      const review = {
        ...followup,
        elapsedMs: Date.now() - reviewStart,
        wire: reviewWire,
        ...failures(followup.rows, reviewWire),
      }
      const reviewMetrics = measureTurn({
        rows: review.rows,
        phase: 'review',
        wire: reviewWire,
        tokens: review.tokens,
        mode: config.mode,
        receiver: feedbackReceiver.calls(),
      })
      const followupEvidence = {
        ...phaseIdentity(),
        changes,
        prompt: reviewPrompt,
        ...review,
        receiver: feedbackReceiver.calls(),
        ...(task === 'drift' || task === 'impact' || options.entry === 'paired'
          ? { metrics: reviewMetrics }
          : {}),
      }
      const score = scorePair(submission, followupEvidence)
      const blame = score.reload.received
        ? feedback(review.rows, score.review.trace, score.reload.target)
        : null
      const after = desktopPids()
      const reload = {
        ...score.reload,
        desktopPids: { before: originalPids, after },
        desktopRetained:
          task === 'computer'
            ? originalPids.length === 1 &&
              after.length === 1 &&
              Number.isSafeInteger(originalPids[0]) &&
              originalPids[0] > 0 &&
              after[0] === originalPids[0]
            : null,
      }
      save('review', {
        ...followupEvidence,
        reload,
        blame,
        continuity: score.continuity,
        trace: score.review.trace,
      })
      console.log(
        `${task} ${variant} feedback ${blame ? 'received' : 'missing'} · ${reload.path} · ${review.calls} calls · ${review.tokens ?? '-'} tokens`,
      )
      const calibrated =
        score.continuous &&
        review.ok &&
        reload.received &&
        reload.listed &&
        (reload.path === 'explicit reload' || (config.live && reload.path === 'automatic')) &&
        (task !== 'computer' || (reload.desktop === true && reload.desktopRetained === true)) &&
        (resultProbe === null || resultProbe.pass)
      return {
        chain,
        calibrated,
        resultCalibration: resultProbe,
        solve,
        review,
        pass,
        reload,
        blame,
        score,
        verdict,
        solveMetrics,
        effects,
        reviewMetrics,
      }
    } finally {
      try {
        await sdk.close()
      } finally {
        await receiver?.close()
      }
    }
  } finally {
    await p.close()
  }
}
