import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { artifactPaths, REPO_ROOT } from 'e2e/harness/context'
import { isListening } from 'e2e/harness/ports'
import { writeProfile } from 'e2e/harness/profile'

import { serveReceiver } from './blame.ts'
import { lab, questions, tasks } from './lab.ts'
import { live, model, provider } from './provider.ts'
import { scorePair } from './rescore.ts'
import { feedback, grade, installFeedback } from './score.ts'
import { session } from './sdk.ts'

import type { Receiver } from './blame.ts'
import type { Lab, Task } from './lab.ts'

const port = 43856
const { BENCH_BEFORE: before, BENCH_RUNTIME: runtime } = process.env
if (!before || !runtime) throw new Error('Start with pnpm benchmark or pnpm benchmark:live')
const mode = live ? 'live' : 'smoke'
const { runId, logRoot: out } = artifactPaths('benchmark', `${mode}-`)
fs.mkdirSync(out, { recursive: true, mode: 0o700 })
console.log(`${mode} · ${model} · ${out}`)
const reviewPrompt = `交卷已锁定，不要再改答案。我刚从外部在节点 bench 的 /work/.mcp.json 里增加了服务 blame。沿用刚才打开的工作区，不要关闭或重开（仅在之前从未打开时才首次打开）。每次显式指定原 ws: 目标。先列出该工作区当前的 MCP 工具，不要先重载；若没看到 blame，只重载 blame 服务，再列出它的工具。实际调用其唯一工具 blame 一次，用中文简短报告：issues 是答题时亲遇的问题，limitations 是这套 harness 的不足，suggestions 是具体改进建议。没有就写“无”，不要编造，不要评述这次追问。只在收到回执后简短确认。`

async function play(
  env: Lab,
  task: Task,
  variant: string,
  save: (phase: string, value: unknown) => void,
) {
  const { dir, key } = env
  const startMs = Date.now()
  const p = await provider(dir, task)
  try {
    fs.writeFileSync(
      `${dir}/patch.yml`,
      `- id: dsh-grimoire
  config:
    trusted:
      - name: bench
        key: "${key}"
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
      const prompt = `Open the project at /work on remote node bench as a workspace and leave it open. Keep the answer short.\n${fs.readFileSync(`${questions}/${task}/prompt.txt`, 'utf8').trim()}`
      const [answer] = await Promise.all([sdk.prompt(prompt), p.ready()])
      const solve = { ...answer, elapsedMs: Date.now() - startMs, wire: p.wire }
      const verdict = grade(env, task, solve.rows)
      const pass = verdict.pass && solve.ok
      const common = { runId, mode, model, task, variant, workerPid: env.worker.pid }
      const submission = { ...common, prompt, ...solve, verdict, pass }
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
      const reviewStart = Date.now()
      const followup = await sdk.prompt(reviewPrompt)
      const review = { ...followup, elapsedMs: Date.now() - reviewStart, wire: p.wire }
      const followupEvidence = {
        ...common,
        changes,
        prompt: reviewPrompt,
        ...review,
        receiver: receiver.calls(),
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
      if (
        !live &&
        (!score.continuous ||
          !reload.received ||
          !reload.reloaded ||
          reload.path !== 'explicit reload' ||
          (task === 'computer' && (!reload.desktop || !reload.desktopRetained)))
      )
        throw new Error(`In-process calibration failed: ${JSON.stringify(reload)}`)
      return { solve, review, pass, reload, blame, score }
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

async function attempt(variant: string, base: string, task: Task, runtimePath: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-bench-'))
  const save = (phase: string, value: unknown) =>
    fs.writeFileSync(
      path.join(out, `${task}-${variant}-${phase}.json`),
      JSON.stringify(value, null, 2) + '\n',
      { mode: 0o600 },
    )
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
    const env = await lab(base, dir, task, runtimePath, port)
    try {
      const { solve, review, pass, reload, blame, score } = await play(env, task, variant, save)
      return {
        task,
        variant,
        pass,
        independentPass: score.independentPass,
        evidence: score.evidence,
        continuous: score.continuous,
        firstFailure: score.solve.firstFailure,
        recovered: score.solve.recovered,
        reviewFailure: score.review.firstFailure,
        reload,
        calls: solve.calls,
        errors: solve.failed,
        ms: solve.elapsedMs,
        tokens: solve.tokens,
        cached: solve.cache,
        output: solve.output,
        trace: solve.rows.map((r, i) => {
          const target =
            r.tool === 'mcp_tool_call' &&
            r.input &&
            typeof r.input === 'object' &&
            'tool' in r.input
              ? String(r.input.tool)
              : r.tool
          const status = score.solve.trace[i].result
          return status === 'ok' ? target : `${target} (${status})`
        }),
        reviewReason: review.reason,
        reviewCalls: review.calls,
        reviewTokens: review.tokens,
        reviewCached: review.cache,
        reviewMs: review.elapsedMs,
        blame,
      }
    } finally {
      await env.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

for (const n of [port, 43857]) if (await isListening(n)) throw new Error(`Port in use: ${n}`)
const selected = process.argv.slice(2).filter((a) => !a.startsWith('--'))
if (selected.some((s) => !tasks.some((t) => s === t)))
  throw new Error(`Expected one or more of: ${tasks.join(', ')}`)
const results = []
for (const task of tasks) {
  if (selected.length ? !selected.includes(task) : task === 'repair') continue
  // Alternate which build sees a fresh prompt prefix first.
  const variants = [
    ['before', before],
    ['after', REPO_ROOT],
  ]
  if (task === 'cli') variants.reverse()
  for (const [variant, base] of variants) {
    const row = await attempt(variant, base, task, runtime)
    results.push(row)
    fs.writeFileSync(
      `${out}/summary.json`,
      JSON.stringify(
        { runId, mode, model, baseline: process.env.BENCH_REV, samples: results.length, results },
        null,
        2,
      ) + '\n',
    )
    fs.writeFileSync(
      `${out}/report.txt`,
      [
        `${row.evidence} | ${model} | ${process.env.BENCH_REV} vs working build | ${results.length} samples`,
        'Solve elapsed includes dsh startup. Review is separate. Tokens include cache reads; - means unmeasured.',
        ...results.map((r) =>
          [
            `\n${r.task} / ${r.variant}   ${r.pass ? 'PASS' : 'FAIL'} (independent: ${r.independentPass})   ${r.calls} calls, ${r.errors} failed, ${r.ms} ms, ${r.tokens ?? '-'} tokens (${r.cached ?? '-'} cached)`,
            `  ${r.trace.join(' -> ')}`,
            `  Solve first failure: ${r.firstFailure ? `${r.firstFailure.tool}: ${r.firstFailure.result}; successful retry: ${r.recovered}` : 'none'}`,
            `  MCP: ${r.reload.path} on ${r.reload.target ?? '-'}; continuous: ${r.continuous}; pending hint: ${r.reload.pendingHint}; visible before reload: ${r.reload.visibleBefore ?? 'unknown'}; reload running: ${r.reload.reloaded}; listed: ${r.reload.listed}; desktop PID retained: ${r.reload.desktopRetained ?? '-'}; list_apps: ${r.reload.desktop ?? 'not run'}`,
            `  Review: ${r.reviewCalls} calls, ${r.reviewTokens ?? '-'} tokens (${r.reviewCached ?? '-'} cached), ${r.reviewMs} ms; end: ${r.reviewReason}`,
            `  Review first failure: ${r.reviewFailure ? `${r.reviewFailure.tool}: ${r.reviewFailure.result}` : 'none'}; first blame success: ${r.reload.firstCall ?? 'not attempted'}; retries: ${r.reload.retries}; recovered: ${r.reload.recovered}; receipt: ${r.reload.received}`,
            ...(r.blame
              ? [
                  `  Issues: ${r.blame.issues}`,
                  `  Harness: ${r.blame.limitations}`,
                  `  Suggestions: ${r.blame.suggestions}`,
                ]
              : ['  No validated blame receipt.']),
          ].join('\n'),
        ),
      ].join('\n') + '\n',
    )
    if (
      !row.pass ||
      !row.reload.received ||
      !row.continuous ||
      (row.task === 'computer' && (!row.reload.desktopRetained || !row.reload.desktop)) ||
      !['explicit reload', 'automatic'].includes(row.reload.path)
    )
      process.exitCode = 1
  }
}
console.log(`Report: ${out}/report.txt`)
