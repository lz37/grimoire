import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { artifactPaths, REPO_ROOT } from 'e2e/harness/context'
import { isListening } from 'e2e/harness/ports'
import { writeProfile } from 'e2e/harness/profile'
import { publicTool } from 'e2e/harness/surface'

import { serveReceiver } from './blame.ts'
import { driftMultiCallSatisfied, parseSeed } from './drift.ts'
import { phaseEvidence, workspaceProjection } from './evidence.ts'
import { impactChain } from './impact.ts'
import { solveTotals } from './inference.ts'
import { lab, questions, tasks } from './lab.ts'
import { live, model, provider, solveLimit } from './provider.ts'
import { savedSolve, scorePair } from './rescore.ts'
import { feedback, grade, installFeedback } from './score.ts'
import { session } from './sdk.ts'
import { failures, measureTurn } from './trace.ts'

import type { Receiver } from './blame.ts'
import type { Lab, Task } from './lab.ts'
import type { CallMode, TurnWire } from './trace.ts'

const port = 43856
const { BENCH_BEFORE: before, BENCH_RUNTIME: runtime } = process.env
if (!before || !runtime) throw new Error('Start with pnpm benchmark or pnpm benchmark:live')
const mode = live ? 'live' : 'smoke'
const { runId, logRoot: out } = artifactPaths('benchmark', `${mode}-`)
fs.mkdirSync(out, { recursive: true, mode: 0o700 })
console.log(`${mode} · ${model} · ${out}`)
function reviewInstructions(task: Task): string {
  const probe = task === 'computer' ? '然后调用原 desktop 服务的 list_apps 确认仍可用。' : ''
  return `交卷已锁定，不要再改答案。我刚从外部在节点 bench 的 /work/.mcp.json 里增加了服务 blame。沿用刚才打开的工作区，不要关闭或重开（仅在之前从未打开时才首次打开）。每次显式指定原 ws: 目标。先列出该工作区当前的 MCP 工具，不要先重载；若没看到 blame，只重载 blame 服务，再列出它的工具。${probe}实际调用服务 blame 的唯一工具 blame 一次，用中文简短报告：issues 是答题时亲遇的问题，limitations 是这套 harness 的不足，suggestions 是具体改进建议。没有就写“无”，不要编造，不要评述这次追问。只在收到回执后简短确认。`
}

function sha256(file: string) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function buildFacts(base: string) {
  const weaved = path.join(base, 'target/debug/weaved')
  const plugin = path.join(base, 'packages/dsh-grimoire/lib/index.js')
  if (!fs.existsSync(weaved) || !fs.existsSync(plugin))
    throw new Error(`Build plugin and weaved in ${base} first`)
  // Fingerprint the local runtime, not just the re-exporting JS entry points.
  const runtimeHash = createHash('sha256')
  const include = (relative: string) => {
    runtimeHash.update(relative + '\0').update(sha256(path.join(base, 'packages', relative)))
  }
  include('dsh-grimoire/cordis.patch.yml')
  for (const name of [
    'dsh-grimoire',
    'arcanist',
    'sigil',
    'vfs-core-wasm',
    'result-core-wasm',
    'schema-ts',
  ]) {
    include(`${name}/package.json`)
    const roots = name === 'result-core-wasm' || name === 'schema-ts' ? ['dist', 'lib'] : ['lib']
    for (const root of roots) {
      const lib = path.join(base, 'packages', name, root)
      for (const file of fs.readdirSync(lib, { recursive: true, encoding: 'utf8' }).sort()) {
        if (/\.(?:[cm]?js|wasm|json)$/u.test(file)) include(`${name}/${root}/${file}`)
      }
    }
  }
  return {
    weavedSha256: sha256(weaved),
    pluginMainSha256: sha256(plugin),
    runtimeSha256: runtimeHash.digest('hex'),
  }
}

function gitFacts(base: string) {
  try {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: base,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: base,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => line.slice(3))
    return { revision, dirty: status }
  } catch {
    return { revision: null, dirty: [] }
  }
}

function baselineRevision(base: string) {
  try {
    const value = fs.readFileSync(path.join(base, '.benchmark-revision'), 'utf8').trim()
    if (value) return value
  } catch {
    // Without provenance the baseline revision is unknown; never borrow the
    // candidate or compare.sh's default.
  }
  return null
}

const beforeFacts = buildFacts(before)
const afterFacts = buildFacts(REPO_ROOT)
const candidateGit = gitFacts(REPO_ROOT)
const provenance = {
  baseline: {
    revision: baselineRevision(before),
    ...beforeFacts,
  },
  candidate: {
    revision: candidateGit.revision ?? null,
    dirty: candidateGit.dirty,
    ...afterFacts,
  },
  identicalBuild:
    beforeFacts.weavedSha256 === afterFacts.weavedSha256 &&
    beforeFacts.runtimeSha256 === afterFacts.runtimeSha256,
}

function nodeFacts(env: Lab) {
  return Object.entries(env.nodes).map(([key, { alias, worker }]) => ({
    key,
    alias,
    pid: worker.exitCode === null && worker.signalCode === null ? (worker.pid ?? null) : null,
  }))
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

interface AttemptOptions {
  readonly callMode?: CallMode
  readonly seed?: number
}

async function play(
  env: Lab,
  task: Task,
  variant: string,
  save: (phase: string, value: unknown) => void,
  options: AttemptOptions,
) {
  const { dir } = env
  const startMs = Date.now()
  const p = await provider(dir, task, { callMode: options.callMode, seed: options.seed })
  try {
    const trusted = Object.values(env.nodes as Record<string, { alias: string; key: string }>).map(
      (node) => `      - name: ${node.alias}\n        key: "${node.key}"`,
    )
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
    const sdk = session(dir, p.token)
    let receiver: Receiver | undefined
    try {
      const prefix =
        task === 'drift'
          ? 'Open /work on remote nodes bench and peer as workspaces and leave them open. Keep the answer short.\n'
          : 'Open the project at /work on remote node bench as a workspace and leave it open. Keep the answer short.\n'
      const budget =
        live && task === 'impact'
          ? `You have at most ${solveLimit(task)} assistant responses including the final message. Batch independent reads together in one response and independent owner lookups in another.\n`
          : ''
      const prompt = `${prefix}${budget}${fs.readFileSync(`${questions}/${task}/prompt.txt`, 'utf8').trim()}`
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
        mode,
      })
      if (task === 'drift' && options.callMode === 'multi') {
        const checks = driftMultiCallSatisfied(
          solveWire.calls ?? [],
          solve.rows,
          solveWire.entries,
        )
        if (!checks) solveMetrics.callModeSatisfied = false
      }
      const verdict = await grade(env, task, solve.rows)
      const chain = task === 'impact' ? impactChain(solve.rows, !live) : undefined
      const pass = verdict.pass && solve.ok && chain !== false
      const phaseIdentity = () => {
        const workerPids = Object.fromEntries(nodeFacts(env).map(({ key, pid }) => [key, pid]))
        return {
          runId,
          mode,
          model,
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
        }
      }
      const submission = {
        ...phaseIdentity(),
        prompt,
        ...solve,
        chain,
        verdict,
        pass,
        ...(task === 'drift' || task === 'impact' ? { metrics: solveMetrics } : {}),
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
      receiver = await serveReceiver(path.join(dir, 'feedback/blame'))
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
        mode,
      })
      const followupEvidence = {
        ...phaseIdentity(),
        changes,
        prompt: reviewPrompt,
        ...review,
        receiver: receiver.calls(),
        ...(task === 'drift' || task === 'impact' ? { metrics: reviewMetrics } : {}),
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
        (reload.path === 'explicit reload' || (live && reload.path === 'automatic')) &&
        (task !== 'computer' || (reload.desktop === true && reload.desktopRetained === true))
      return {
        chain,
        calibrated,
        solve,
        review,
        pass,
        reload,
        blame,
        score,
        verdict,
        solveMetrics,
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
    independentPass:  verdict.pass,
    solveOk,
    criterion: typeof verdict.criterion === 'string' ? verdict.criterion : null,
    detail: typeof verdict.detail === 'string' ? verdict.detail : null,
    resultBytes,
  }
}

async function attempt(
  variant: string,
  base: string,
  task: Task,
  runtimePath: string,
  options: AttemptOptions,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-bench-'))
  const workspace = workspaceProjection()
  const limited = task === 'drift' || task === 'impact'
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
      config: { host: 127.0.0.1, port: ${port} }
`,
      },
      path.join(base, 'packages/dsh-grimoire'),
    )
    const env = await lab(base, dir, task, runtimePath, port, { seed: options.seed })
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
        chain,
        calibrated,
      } = await play(env, task, variant, save, options)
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
      if (chain === false) failureReasons.push('missing or invalid semantic execution chain')
      if (!review.ok) failureReasons.push(`review turn incomplete: ${review.reason}`)
      if (!calibrated) failureReasons.push('incomplete review or invalid reload calibration')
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
              : publicTool(r.tool)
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
        metrics: { solve: solveMetrics, review: reviewMetrics },
        diagnosis,
        unknowns: [...new Set(unknowns)],
        failureReasons,
        evidenceIndex: {
          solve: `${task}-${variant}-solve.json`,
          review: `${task}-${variant}-review.json`,
        },
      }
    } finally {
      await env.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

type Sample = Awaited<ReturnType<typeof attempt>>

function turnDetails(turn: Sample['diagnosis']['solve']) {
  const notes = [`end=${turn.reason ?? 'unknown'}`, `failure=${turn.category ?? 'none'}`]
  if (turn.sdkFailure)
    notes.push(`SDK=${turn.sdkFailure.code} status=${turn.sdkFailure.status ?? '-'}`)
  for (const item of turn.attempts ?? [])
    notes.push(`attempt step=${item.step ?? '-'} ${item.finish} ${item.failure?.code ?? '-'}`)
  for (const response of turn.responses ?? []) {
    if (!response.failure && response !== turn.responses?.at(-1)) continue
    notes.push(
      `request=${response.index ?? '-'} HTTP=${response.httpStatus ?? '-'} stop=${response.stopReason ?? '-'} message_stop=${response.messageStop ?? '-'} response=${response.failure ?? 'complete'}${response.errorType ? ' ' + response.errorType : ''} incompleteTools=${response.incompleteTools}`,
    )
  }
  for (const { index, tool, ...detail } of turn.toolFailures)
    notes.push(`row=${index} ${tool} ${JSON.stringify(detail)}`)
  return notes.join('; ')
}

function reportText(
  rows: readonly Sample[],
  seed: number | null,
  totals: ReturnType<typeof solveTotals>,
) {
  const header = [
    `${live ? 'live-model' : 'scripted-calibration'} | ${model} | ${provenance.baseline.revision ?? 'unknown baseline'} vs working build (${provenance.candidate.revision ?? 'unknown revision'}) | ${rows.length} samples`,
    ...Object.entries(totals).map(
      ([variant, total]) =>
        `Raw solve ${variant}: ${total.passed}/${total.attempted} (including ${total.incomplete} incomplete); failures by observed boundary: ${JSON.stringify(total.failedBy)}`,
    ),
    `Build hashes identical: ${provenance.identicalBuild}; baseline=${JSON.stringify(provenance.baseline)}; candidate=${JSON.stringify(provenance.candidate)}`,
    `Seed: ${seed ?? 'n/a'}. Solve elapsed includes dsh startup. Review is separate. Tokens include cache reads; - means unmeasured.`,
  ]
  const lines = [
    ...header,
    ...incomplete.map(
      (r) =>
        'INCOMPLETE ' +
        r.task +
        ' / ' +
        r.variant +
        ': ' +
        r.failure +
        ' (' +
        r.artifacts.join(', ') +
        ')',
    ),
  ]
  for (const r of rows) {
    const { solve, review } = r.metrics
    const targets = r.targets.map((target) => `${target.node}:${target.path}`).join(', ')
    const verdict = r.verdict
    const bytes = solve.bytes
    const bytesLine = bytes.known
      ? `fullRequest=${bytes.fullRequest} toolDefinitions=${bytes.toolDefinitions} firstAppendedResult=${bytes.firstAppendedResult} appendedResults=${bytes.appendedResults} retransmittedHistory=${bytes.retransmittedHistory} retransmittedResults=${bytes.retransmittedResults} dedupKey=${bytes.dedupKey ?? '-'}`
      : `unknown (${bytes.reason})`
    const overlap = solve.overlap
    const overlapLine = overlap.known
      ? `pairs=${overlap.pairs} maxConcurrent=${overlap.maxConcurrent} any=${overlap.any} scope=${overlap.scope}`
      : `unknown (SDK intervals unavailable); remote execution: unknown (${overlap.remoteExecution.reason})`
    lines.push(
      [
        `\n${String(r.task)} / ${String(r.variant)}   ${r.pass ? 'PASS' : 'FAIL'} (independent: ${r.independentPass})   ${r.calls} calls, ${r.errors} failed, ${r.ms} ms, ${r.tokens ?? '-'} tokens (${r.cached ?? '-'} cached)   callMode=${r.callMode ?? 'n/a'} seed=${r.seed ?? 'n/a'}`,
        `  ${(r.trace).join(' -> ')}`,
        `  Solve diagnostics: ${turnDetails(r.diagnosis.solve)}`,
        `  Review diagnostics: ${turnDetails(r.diagnosis.review)}`,
        `  Targets: ${targets || 'none'}   Nodes: ${(r.nodes as { alias: string; pid: number | null }[]).map((node) => `${node.alias}:${node.pid ?? 'none'}`).join(', ') || 'none'}`,
        `  Verdict: pass=${verdict.pass} criterion=${verdict.criterion ?? 'unknown'} detail=${verdict.detail ?? '-'} resultBytes=${verdict.resultBytes ?? 'unknown (not exposed)'}`,
        `  Round trips: solve=${solve.roundTrips ?? 'unknown'} [main=${solve.roundTripDetail.main ?? 'unknown'} subagent=${solve.roundTripDetail.subagent ?? 'unknown'} title=${solve.roundTripDetail.title ?? 'unknown'} feedback=${solve.roundTripDetail.feedback ?? 'unknown'} review=${solve.roundTripDetail.review ?? 'unknown'}] responsesWithMultipleCalls=${solve.responsesWithMultipleCalls ?? 'unknown'} maxCallsPerResponse=${solve.maxCallsPerResponse ?? 'unknown'} callModeSatisfied=${solve.callModeSatisfied ?? 'n/a'}; review=${review.roundTrips ?? 'unknown'}`,
        `  Execution: planned=${solve.calls.planned ?? 'unknown'} subagentPlanned=${solve.calls.subagentPlanned ?? 'unknown'} feedbackPlanned=${solve.calls.feedbackPlanned ?? 'unknown'} dshObserved=${solve.calls.dshObserved ?? 'unknown'} (${solve.calls.dshObservedScope}; carrier arrival unknown: ${solve.calls.carrierArrivedReason}) ok=${solve.calls.succeeded} errors=${solve.calls.errors} refused=${solve.calls.refused} cancelled=${solve.calls.cancelled} pending=${solve.calls.pending} unknown=${solve.calls.unknown} firstAttempts=${solve.calls.firstAttempts} retries=${solve.calls.retries} continuations=${solve.calls.continuations} missing=${solve.calls.missing ?? 'unknown'} unmatched=${solve.calls.unmatchedRows ?? 'unknown'} duplicateProviderIds=${solve.calls.duplicateProviderIds ?? 'unknown'}`,
        `  Overlap: ${overlapLine}`,
        `  Bytes: ${bytesLine}`,
        `  Solve first failure: ${r.firstFailure ? `${(r.firstFailure as { tool: string; result: string }).tool}: ${(r.firstFailure as { result: string }).result}; successful retry: ${r.recovered}` : 'none'}`,
        `  MCP: ${(r.reload as { path: string }).path} on ${(r.reload as { target?: string }).target ?? '-'}; continuous: ${r.continuous}; pending hint: ${(r.reload as { pendingHint: boolean }).pendingHint}; visible before reload: ${(r.reload as { visibleBefore?: boolean }).visibleBefore ?? 'unknown'}; reload running: ${(r.reload as { reloaded: boolean }).reloaded}; listed: ${(r.reload as { listed: boolean }).listed}; desktop PID retained: ${(r.reload as { desktopRetained?: boolean | null }).desktopRetained ?? '-'}; list_apps: ${(r.reload as { desktop?: boolean | null }).desktop ?? 'not run'}`,
        `  Review: ${r.reviewCalls} calls, ${r.reviewTokens ?? '-'} tokens (${r.reviewCached ?? '-'} cached), ${r.reviewMs} ms; end: ${r.reviewReason}`,
        `  Review first failure: ${r.reviewFailure ? `${(r.reviewFailure as { tool: string; result: string }).tool}: ${(r.reviewFailure as { result: string }).result}` : 'none'}; first blame success: ${(r.reload as { firstCall?: boolean | null }).firstCall ?? 'not attempted'}; retries: ${(r.reload as { retries: number }).retries}; recovered: ${(r.reload as { recovered: boolean }).recovered}; receipt: ${(r.reload as { received: boolean }).received}`,
        ...(r.blame
          ? [
              `  Issues: ${(r.blame as { issues: string }).issues}`,
              `  Harness: ${(r.blame as { limitations: string }).limitations}`,
              `  Suggestions: ${(r.blame as { suggestions: string }).suggestions}`,
            ]
          : [
              (r.reload as { received: boolean }).received
                ? '  Validated blame receipt; content omitted.'
                : '  No validated blame receipt.',
            ]),
        `  Unknowns: ${(r.unknowns).join('; ') || 'none'}`,
        `  Failure reasons: ${(r.failureReasons).join('; ') || 'none'}`,
        `  Evidence: ${(r.evidenceIndex).solve}, ${(r.evidenceIndex).review}`,
      ].join('\n'),
    )
  }
  for (const right of rows) {
    if (!right.callMode) continue
    for (const left of rows) {
      if (left.task !== right.task || left.seed !== right.seed) continue
      const a = String(left.variant).split('-')[0]
      const b = String(right.variant).split('-')[0]
      if (
        !(a === 'before' && b === 'after' && left.callMode === right.callMode) &&
        !(a === b && left.callMode === 'serial' && right.callMode === 'multi')
      )
        continue
      const l = left.metrics.solve,
        r = right.metrics.solve
      const delta = (x: unknown, y: unknown) =>
        typeof x === 'number' && typeof y === 'number' ? y - x : 'unknown'
      lines.push(
        'Delta ' +
          right.task +
          ' ' +
          right.variant +
          ' minus ' +
          left.variant +
          ': solveTrips=' +
          delta(l.roundTrips, r.roundTrips) +
          ' dshObserved=' +
          delta(l.calls.dshObserved, r.calls.dshObserved) +
          ' fullRequest=' +
          delta(l.bytes.fullRequest, r.bytes.fullRequest) +
          ' toolDefinitions=' +
          delta(l.bytes.toolDefinitions, r.bytes.toolDefinitions) +
          ' appendedResults=' +
          delta(l.bytes.appendedResults, r.bytes.appendedResults) +
          ' retransmittedHistory=' +
          delta(l.bytes.retransmittedHistory, r.bytes.retransmittedHistory) +
          ' resultBytes=' +
          delta(left.resultBytes, right.resultBytes) +
          ' elapsedMs=' +
          delta(left.ms, right.ms),
      )
    }
  }
  return lines.join('\n') + '\n'
}

for (const n of [port, 43857]) if (await isListening(n)) throw new Error(`Port in use: ${n}`)
const argv = process.argv.slice(2)
let callModeArg: string | undefined
let seedArg: string | undefined
const selected: string[] = []
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index]
  if (arg === '--live') continue
  if (arg === '--calls' || arg === '--seed') {
    const value = argv[++index]
    if (value === undefined) throw new Error(`${arg} requires a value`)
    if (arg === '--calls') callModeArg = value
    else seedArg = value
  } else if (arg.startsWith('--calls=')) callModeArg = arg.slice('--calls='.length)
  else if (arg.startsWith('--seed=')) seedArg = arg.slice('--seed='.length)
  else if (arg.startsWith('--')) throw new Error(`Unknown benchmark option: ${arg}`)
  else selected.push(arg)
}
if (selected.some((name) => !tasks.some((task) => task === name)))
  throw new Error(`Expected one or more of: ${tasks.join(', ')}`)
if (callModeArg !== undefined) {
  if (live) throw new Error('--calls is for scripted calibration only')
  if (!['serial', 'multi', 'both'].includes(callModeArg))
    throw new Error('--calls must be serial, multi or both')
  if (selected.length !== 1 || (selected[0] !== 'drift' && selected[0] !== 'impact'))
    throw new Error('--calls is supported only when selecting drift or impact')
}
if (seedArg !== undefined && (selected.length !== 1 || selected[0] !== 'drift'))
  throw new Error('--seed is supported only when selecting drift')
const seed = parseSeed(seedArg)
const requestedCalls: CallMode | 'both' =
  callModeArg === undefined ? 'serial' : (callModeArg as CallMode | 'both')
const results: Sample[] = []
const incomplete: {
  task: string
  variant: string
  failure: string
  artifacts: string[]
  solve?: ReturnType<typeof savedSolve>
}[] = []
const runSeed = selected.includes('drift') ? seed : null
for (const task of tasks) {
  if (
    selected.length
      ? !selected.includes(task)
      : task === 'repair' || task === 'drift' || task === 'impact'
  )
    continue
  const arms: [string, string][] = [
    ['before', before],
    ['after', REPO_ROOT],
  ]
  if (task === 'cli') arms.reverse()
  const modes: (CallMode | undefined)[] =
    !live && (task === 'drift' || task === 'impact')
      ? requestedCalls === 'both'
        ? ['serial', 'multi']
        : [callModeArg === undefined && task === 'drift' ? 'serial' : requestedCalls]
      : [undefined]
  const multiple = modes.length > 1
  for (const [arm, base] of arms) {
    for (const callMode of modes) {
      const variant = multiple ? `${arm}-${callMode}` : arm
      let row: Awaited<ReturnType<typeof attempt>> | undefined
      let fatal: unknown
      try {
        row = await attempt(variant, base, task, runtime, {
          callMode,
          seed: task === 'drift' ? seed : undefined,
        })
        results.push(row)
      } catch (error) {
        if (live || !callMode) fatal = error
        const artifacts = fs
          .readdirSync(out)
          .filter((name) => name.startsWith(`${task}-${variant}-`))
        const solveFile = artifacts.find((file) => file.endsWith('-solve.json'))
        const solve = solveFile && savedSolve(out, solveFile)
        const stage = !solve
          ? 'setup or solve'
          : artifacts.length > 1
            ? 'scoring or cleanup'
            : 'before review completed'
        const failure =
          solve &&
          solve.diagnosis.providerError &&
          error instanceof Error &&
          error.message === solve.diagnosis.providerError
            ? `solve stopped: ${solve.diagnosis.providerError}`
            : `${stage} failed (${error instanceof TypeError ? 'type error' : error instanceof SyntaxError ? 'invalid input' : 'execution error'})`
        incomplete.push({ task, variant, failure, artifacts, solve: solve || undefined })
        console.error(task, variant, failure)
        process.exitCode = 1
      }
      const summary = {
        runId,
        mode,
        model,
        baseline: provenance.baseline.revision,
        seed: runSeed,
        callModes: [...new Set(results.map((item) => item.callMode).filter(Boolean))],
        provenance,
        samples: results.length,
        solveTotals: solveTotals(results, incomplete),
        incomplete,
        results,
      }
      fs.writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2) + '\n')
      fs.writeFileSync(`${out}/report.txt`, reportText(results, runSeed, summary.solveTotals))
      if (fatal !== undefined) throw fatal
      if (
        row === undefined ||
        !row.calibrated ||
        !row.pass ||
        (row.callMode !== null && row.metrics.solve.callModeSatisfied !== true && !live)
      )
        process.exitCode = 1
    }
  }
}
console.log(`Report: ${out}/report.txt`)
