import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { writeProfile } from 'e2e/harness/profile'

import { RUN_PORT } from '../runtime/config.ts'
import { lab } from '../runtime/lab.ts'
import { phaseEvidence, workspaceProjection } from '../trace/evidence.ts'
import { toolLabel } from '../trace/rows.ts'

import { nodeFacts, play } from './play.ts'

import type { ResultCalibration } from '../calibration/result-calibration.ts'
import type { FailureCall } from '../metrics/activity.ts'
import type { TurnMetrics } from '../metrics/metrics.ts'
import type { BenchmarkConfig, BenchmarkEntry, PairedArm } from '../runtime/config.ts'
import type { Lab } from '../runtime/lab.ts'
import type { Task } from '../tasks/catalog.ts'
import type { dispatchStats } from '../tasks/dispatch-evidence.ts'

import type { AttemptOptions } from './play.ts'

export interface AttemptContext {
  readonly out: string
  readonly runId: string
  readonly config: BenchmarkConfig
}

export interface NodeFact {
  readonly key: string
  readonly alias: string
  readonly pid: number | null
}

export interface ReloadSample {
  readonly target?: string
  readonly held: boolean
  readonly peerHeld: boolean
  readonly visibleBefore: boolean | null
  readonly reloaded: boolean
  readonly listed: boolean
  readonly desktop: boolean | null
  readonly path: string
  readonly pendingHint: boolean
  readonly attempted: boolean
  readonly attempts: number
  readonly firstCall: boolean | null
  readonly firstResult: string | null
  readonly retries: number
  readonly recovered: boolean
  readonly received: boolean
  readonly receiptSource?: string
  readonly desktopPids?: { readonly before: number[]; readonly after: number[] }
  readonly desktopRetained?: boolean | null
}

export interface VerdictSummary {
  readonly pass: boolean
  readonly independentPass: boolean
  readonly solveOk: boolean
  readonly criterion: string | null
  readonly detail: string | null
  readonly resultBytes: number | null
}

export interface BlameReport {
  readonly issues: string
  readonly limitations: string
  readonly suggestions: string
}

export interface TurnSdkFailure {
  readonly code: string
  readonly status?: number
}

export interface TurnAttempt {
  readonly step?: number
  readonly finish: string
  readonly failure?: TurnSdkFailure
}

export interface TurnResponse {
  readonly index?: number
  readonly httpStatus?: number
  readonly stopReason?: string
  readonly messageStop?: boolean
  readonly failure?: string
  readonly errorType?: string
  readonly incompleteTools?: number
}

export interface TurnGap {
  readonly request: number
  readonly tool: string
  readonly boundary: string
}

export interface TurnToolFailure {
  readonly index: number
  readonly tool: string
  readonly code?: string
  readonly missing?: readonly string[]
  readonly exitCode?: number
}

export interface TurnDiagnosis {
  readonly category: string | null
  readonly reason: string | null
  readonly sdkFailure?: TurnSdkFailure
  readonly attempts?: readonly TurnAttempt[]
  readonly providerError?: string
  readonly responses?: readonly TurnResponse[]
  readonly gaps?: readonly TurnGap[] | null
  readonly toolFailures: readonly TurnToolFailure[]
}

export interface AttemptSample {
  readonly task: Task
  readonly variant: string
  readonly entry: BenchmarkEntry
  readonly path: PairedArm | null
  readonly callMode: 'serial' | 'multi' | null
  readonly seed: number | null
  readonly pass: boolean
  readonly independentPass: boolean | null
  readonly calibrated: boolean
  readonly chain: boolean | undefined
  readonly evidence: string
  readonly continuous: boolean
  readonly firstFailure: FailureCall | null
  readonly recovered: boolean | null
  readonly reviewFailure: FailureCall | null
  readonly reload: ReloadSample
  readonly calls: number
  readonly errors: number
  readonly ms: number
  readonly maxTokens: number
  readonly tokens: number | null
  readonly cached: number | null
  readonly output: number | null
  readonly trace: string[]
  readonly reviewReason: string
  readonly reviewCalls: number
  readonly reviewTokens: number | null
  readonly reviewCached: number | null
  readonly reviewMs: number
  readonly blame: BlameReport | null | undefined
  readonly verdict: VerdictSummary
  readonly resultBytes: number | null
  readonly targets: readonly { readonly node: string; readonly path: string }[]
  readonly nodes: readonly NodeFact[]
  readonly resultCalibration: ResultCalibration | null
  readonly metrics: { readonly solve: TurnMetrics; readonly review: TurnMetrics }
  readonly effects?: ReturnType<typeof dispatchStats>
  readonly diagnosis: { readonly solve: TurnDiagnosis; readonly review: TurnDiagnosis }
  readonly unknowns: string[]
  readonly failureReasons: string[]
  readonly evidenceIndex: {
    readonly solve: string
    readonly review: string
    readonly transcript: string
  }
}

export function transcriptFile(task: Task, variant: string) {
  return `transcripts/${task}-${variant}.jsonl`
}

function targetsOf(rows: readonly { tool: string; status: string; result: string }[]) {
  const seen = new Set<string>()
  const targets: { node: string; path: string }[] = []
  for (const row of rows) {
    if (row.tool !== 'ws_open' || row.status !== 'completed') continue
    const match = /\bnode=([^\s]+) workspace=[a-z0-9._-]+ path=([^\s]+)/u.exec(row.result)
    if (!match) continue
    const key = `${match[1]}:${match[2]}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({ node: match[1], path: match[2] })
  }
  return targets
}

function verdictSummary(
  verdict: {
    pass: boolean
    output?: string
    criterion: string
    detail?: string
    resultBytes?: number
  },
  pass: boolean,
  solveOk: boolean,
) {
  const output = typeof verdict.output === 'string' ? verdict.output : undefined
  const resultBytes =
    typeof verdict.resultBytes === 'number'
      ? verdict.resultBytes
      : output !== undefined
        ? Buffer.byteLength(output, 'utf8')
        : null
  return {
    pass,
    independentPass: verdict.pass,
    solveOk,
    criterion: typeof verdict.criterion === 'string' ? verdict.criterion : null,
    detail: typeof verdict.detail === 'string' ? verdict.detail : null,
    resultBytes,
  }
}

export async function attempt(
  variant: string,
  base: string,
  task: Task,
  runtimePath: string,
  context: AttemptContext,
  options: AttemptOptions,
): Promise<AttemptSample> {
  const { out, runId, config } = context
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-bench-'))
  const transcript = transcriptFile(task, variant)
  const transcriptPath = path.join(out, transcript)
  const workspace = workspaceProjection()
  const limited =
    task === 'drift' || task === 'impact' || (task === 'cli' && options.entry === 'paired')
  const save = (phase: string, value: unknown) => {
    const prepared = limited ? phaseEvidence(value, workspace) : value
    fs.writeFileSync(
      path.join(out, `${task}-${variant}-${phase}.json`),
      JSON.stringify(prepared, null, 2) + '\n',
      { mode: 0o600 },
    )
  }
  try {
    fs.mkdirSync(`${dir}/home`)
    writeProfile(
      {
        dshHome: `${dir}/dsh`,
        name: 'benchmark',
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', 'dsh-grimoire'],
        linkPlugin: true,
        generator: 'benchmark/src/run.ts',
        patchBody: `- insert:
    - id: host-webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config: { host: 127.0.0.1, port: ${RUN_PORT} }
`,
      },
      path.join(base, 'packages/dsh-grimoire'),
    )
    const env: Lab = await lab(base, dir, task, runtimePath, RUN_PORT, {
      seed: options.seed,
      entry: options.entry,
    })
    try {
      const {
        solve,
        review,
        pass,
        reload,
        blame,
        score,
        verdict,
        solveMetrics,
        reviewMetrics,
        effects,
        chain,
        calibrated,
        resultCalibration,
      } = await play(env, task, variant, save, options, {
        runId,
        config,
        transcript: transcriptPath,
      })
      const summary = verdictSummary(verdict, pass, solve.ok)
      if (task !== 'drift' && task !== 'impact') summary.detail = null
      const targets = targetsOf(solve.rows).filter(
        ({ node, path: root }) =>
          !limited || ((node === 'bench' || node === 'peer') && root === '/work'),
      )
      const failureReasons: string[] = []
      const diagnosis = { solve: score.solve.diagnosis, review: score.review.diagnosis }
      for (const [name, turn] of Object.entries(diagnosis)) {
        if (turn.category) failureReasons.push(`${name}: ${turn.category}`)
        for (const gap of turn.gaps ?? [])
          failureReasons.push(`${name} request ${gap.request} ${gap.tool}: ${gap.boundary}`)
      }
      if (chain === false)
        failureReasons.push(
          options.path === 'code-mode'
            ? 'missing or invalid code-mode execution chain'
            : options.path === 'bridge'
              ? 'missing or invalid command bridge execution chain'
              : 'missing or invalid semantic execution chain',
        )
      if (!review.ok) failureReasons.push(`review turn incomplete: ${review.reason}`)
      if (!calibrated) failureReasons.push('incomplete review or invalid reload calibration')
      if (resultCalibration && !resultCalibration.pass)
        failureReasons.push(
          `result calibration: ${resultCalibration.reason ?? 'stored result probe failed'}`,
        )
      if (solve.firstFailure)
        failureReasons.push(`solve ${solve.firstFailure.tool}: ${solve.firstFailure.result}`)
      if (review.firstFailure)
        failureReasons.push(`review ${review.firstFailure.tool}: ${review.firstFailure.result}`)
      if (!solve.ok) failureReasons.push('solve turn incomplete')
      if (!verdict.pass)
        failureReasons.push(`verdict: ${summary.detail ?? 'independent check failed'}`)
      if (diagnosis.solve.providerError)
        failureReasons.push(`provider: ${diagnosis.solve.providerError}`)
      if (diagnosis.review.providerError)
        failureReasons.push(`review provider: ${diagnosis.review.providerError}`)
      if (!reload.received) failureReasons.push('blame receipt missing')
      if (options.callMode && solveMetrics.callModeSatisfied !== true)
        failureReasons.push('requested response mode was not verified: ' + options.callMode)
      const unknowns = [...new Set([...solveMetrics.unknowns, ...reviewMetrics.unknowns])]
      if (summary.resultBytes === null) {
        const reason = 'grader did not expose result bytes'
        unknowns.push(reason)
      }
      return {
        task,
        variant,
        entry: options.entry ?? 'baseline',
        path: options.path ?? null,
        callMode: options.callMode ?? null,
        seed: task === 'drift' ? (options.seed ?? 1) : null,
        pass,
        independentPass: score.independentPass,
        calibrated,
        chain,
        evidence: score.evidence,
        continuous: score.continuous,
        firstFailure: solve.firstFailure,
        recovered: solve.recovered,
        reviewFailure: review.firstFailure,
        reload:
          limited && reload.target
            ? { ...reload, target: workspace.target(reload.target) }
            : reload,
        calls: solve.calls,
        errors: solve.failed,
        ms: solve.elapsedMs,
        maxTokens: solve.maxTokens,
        tokens: solve.tokens,
        cached: solve.cache,
        output: solve.output,
        trace: solve.rows.map((r, i) => {
          const target =
            !limited &&
            r.tool === 'mcp_tool_call' &&
            r.input &&
            typeof r.input === 'object' &&
            'tool' in r.input
              ? String(r.input.tool)
              : toolLabel(r.tool)
          const status = score.solve.trace[i].result
          return status === 'ok' ? target : `${target} (${status})`
        }),
        reviewReason: review.reason,
        reviewCalls: review.calls,
        reviewTokens: review.tokens,
        reviewCached: review.cache,
        reviewMs: review.elapsedMs,
        blame: task === 'drift' || task === 'impact' ? undefined : blame,
        verdict: summary,
        resultBytes: summary.resultBytes,
        targets,
        nodes: nodeFacts(env),
        resultCalibration,
        metrics: { solve: solveMetrics, review: reviewMetrics },
        effects,
        diagnosis,
        unknowns: [...new Set(unknowns)],
        failureReasons,
        evidenceIndex: {
          solve: `${task}-${variant}-solve.json`,
          review: `${task}-${variant}-review.json`,
          transcript,
        },
      }
    } finally {
      await env.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
