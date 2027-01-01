import fs from 'node:fs'
import { dirname, join } from 'node:path'

import { artifactPaths, REPO_ROOT } from 'e2e/harness/context'
import { isListening } from 'e2e/harness/ports'

import { resolveMemoryOptions } from './memory/options.ts'
import { runMemoryBenchmark } from './memory/runner.ts'
import { savedSolve } from './rescore.ts'
import { attempt, transcriptFile } from './runner/attempt.ts'
import { buildFacts, buildProvenance, sameBuildProvenance } from './runner/provenance.ts'
import { reportText } from './runner/report.ts'
import { benchmarkConfig, pairedArms, PROVIDER_PORT, RUN_PORT } from './runtime/config.ts'
import { tasks } from './tasks/catalog.ts'
import { parseSeed } from './tasks/drift.ts'
import { solveTotals } from './trace/inference.ts'

import type { AttemptSample } from './runner/attempt.ts'
import type { ArmSnapshot } from './runner/provenance.ts'
import type { IncompleteSample } from './runner/report.ts'
import type { BenchmarkEntry, PairedArm } from './runtime/config.ts'
import type { CallMode } from './runtime/wire.ts'

async function requireFreePorts() {
  if (await isListening(RUN_PORT)) throw new Error(`Port in use: ${RUN_PORT}`)
  if (await isListening(PROVIDER_PORT)) throw new Error(`Port in use: ${PROVIDER_PORT}`)
}

async function main() {
  const argv = process.argv.slice(2)
  const config = benchmarkConfig(process.env, process.argv)
  const { BENCH_BEFORE: before, BENCH_RUNTIME: runtime } = process.env
  if (!runtime) throw new Error('Start with pnpm benchmark or pnpm benchmark:live')
  // No subsequent subprocess (including `weaved init`) needs gateway credentials.
  delete process.env.LITELLM_BASE_URL
  delete process.env.LITELLM_API_KEY

  let callModeArg: string | undefined
  let seedArg: string | undefined
  let entryArg: string | undefined
  let casesArg: string | undefined
  let armsArg: string | undefined
  let taskLimitArg: string | undefined
  let hindsightArg: string | undefined
  let bankArg: string | undefined
  let singleTagGuard = false
  const selected: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--live') continue
    if (arg === '--single-tag-guard') {
      singleTagGuard = true
      continue
    }
    if (
      arg === '--calls' ||
      arg === '--seed' ||
      arg === '--entry' ||
      arg === '--cases' ||
      arg === '--arms' ||
      arg === '--task-limit' ||
      arg === '--hindsight' ||
      arg === '--bank'
    ) {
      const value = argv[++index]
      if (value === undefined) throw new Error(`${arg} requires a value`)
      if (arg === '--calls') callModeArg = value
      else if (arg === '--entry') entryArg = value
      else if (arg === '--seed') seedArg = value
      else if (arg === '--cases') casesArg = value
      else if (arg === '--arms') armsArg = value
      else if (arg === '--task-limit') taskLimitArg = value
      else if (arg === '--hindsight') hindsightArg = value
      else bankArg = value
    } else if (arg.startsWith('--calls=')) callModeArg = arg.slice('--calls='.length)
    else if (arg.startsWith('--seed=')) seedArg = arg.slice('--seed='.length)
    else if (arg.startsWith('--entry=')) entryArg = arg.slice('--entry='.length)
    else if (arg.startsWith('--cases=')) casesArg = arg.slice('--cases='.length)
    else if (arg.startsWith('--arms=')) armsArg = arg.slice('--arms='.length)
    else if (arg.startsWith('--task-limit=')) taskLimitArg = arg.slice('--task-limit='.length)
    else if (arg.startsWith('--hindsight=')) hindsightArg = arg.slice('--hindsight='.length)
    else if (arg.startsWith('--bank=')) bankArg = arg.slice('--bank='.length)
    else if (arg.startsWith('--')) throw new Error(`Unknown benchmark option: ${arg}`)
    else selected.push(arg)
  }
  if (
    entryArg !== undefined &&
    entryArg !== 'baseline' &&
    entryArg !== 'paired' &&
    entryArg !== 'memory'
  )
    throw new Error('--entry must be baseline, paired or memory')
  const inferredEntry = entryArg === undefined && selected.includes('memory') ? 'memory' : entryArg
  const entry: BenchmarkEntry = inferredEntry ?? 'baseline'
  if (selected.some((name) => !tasks.some((task) => task === name)))
    throw new Error(`Expected one or more of: ${tasks.join(', ')}`)
  const memoryOnlyOption =
    casesArg !== undefined ||
    armsArg !== undefined ||
    taskLimitArg !== undefined ||
    hindsightArg !== undefined ||
    bankArg !== undefined ||
    singleTagGuard
  if (memoryOnlyOption && entry !== 'memory')
    throw new Error(
      '--cases, --arms, --task-limit, --hindsight, --bank and --single-tag-guard require the memory entry',
    )
  if (entry === 'memory') {
    if (selected.some((name) => name !== 'memory'))
      throw new Error('The memory entry supports only the memory task')
    if (selected.length === 0) selected.push('memory')
    if (callModeArg !== undefined || seedArg !== undefined)
      throw new Error('--calls and --seed are not supported with the memory entry')
    if (before !== undefined || process.env.BENCH_REV !== undefined)
      throw new Error(
        'The memory entry uses the working tree only; unset BENCH_REV and BENCH_BEFORE',
      )
    const options = resolveMemoryOptions({
      live: config.live,
      casesArg,
      armsArg,
      taskLimitArg,
      hindsightArg,
      bankArg,
      singleTagGuard,
      env: process.env,
    })
    const { runId, logRoot: out } = artifactPaths(
      'benchmark',
      config.live ? 'live-memory-' : 'memory-',
    )
    fs.mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
    fs.mkdirSync(out, { mode: 0o700 })
    console.log(
      `${config.mode} memory · ${config.model} · ${out} · cases=${options.cases.join(',')} arms=${options.arms.join(',')} plannedDshTasks=${options.plannedDshTasks} limit=${options.taskLimit ?? 'none'}`,
    )
    await requireFreePorts()
    await runMemoryBenchmark({
      base: REPO_ROOT,
      runtime,
      out,
      runId,
      config,
      options,
    })
    return
  }
  if (entry === 'paired' && config.live)
    throw new Error('--entry=paired is for offline calibration only')
  const baseline = entry === 'baseline' ? before : undefined
  if (entry === 'baseline' && !baseline)
    throw new Error('Start with pnpm benchmark or pnpm benchmark:live')
  if (entry === 'paired') {
    const paired = ['drift', 'impact', 'cli']
    if (selected.some((name) => !paired.includes(name)))
      throw new Error(`Expected one or more of: ${paired.join(', ')}`)
    if (callModeArg !== undefined) throw new Error('--calls is not supported with --entry=paired')
  }
  if (callModeArg !== undefined) {
    if (config.live) throw new Error('--calls is for scripted calibration only')
    if (!['serial', 'multi', 'both'].includes(callModeArg))
      throw new Error('--calls must be serial, multi or both')
    if (selected.length !== 1 || (selected[0] !== 'drift' && selected[0] !== 'impact'))
      throw new Error('--calls is supported only when selecting drift or impact')
  }
  if (seedArg !== undefined && (selected.length !== 1 || selected[0] !== 'drift'))
    throw new Error('--seed is supported only when selecting drift')
  if (entry === 'paired' && selected.length === 0) selected.push('drift', 'impact', 'cli')
  const seed = parseSeed(seedArg)
  const requestedCalls: CallMode | 'both' =
    callModeArg === undefined
      ? 'serial'
      : callModeArg === 'both'
        ? 'both'
        : callModeArg === 'multi'
          ? 'multi'
          : 'serial'
  const { runId, logRoot: out } = artifactPaths(
    'benchmark',
    entry === 'paired' ? 'paired-' : `${config.mode}-`,
  )
  fs.mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
  fs.mkdirSync(out, { mode: 0o700 })
  console.log(`${entry === 'paired' ? 'paired' : config.mode} · ${config.model} · ${out}`)
  await requireFreePorts()
  const armSnapshots: Record<string, ArmSnapshot> = {}
  let provenance =
    baseline === undefined
      ? sameBuildProvenance(REPO_ROOT, armSnapshots)
      : buildProvenance(baseline)
  const results: AttemptSample[] = []
  const incomplete: IncompleteSample[] = []
  const runSeed = selected.includes('drift') ? seed : null
  for (const task of tasks) {
    if (entry === 'paired') {
      if (!selected.includes(task)) continue
    } else if (
      selected.length
        ? !selected.includes(task)
        : task === 'repair' || task === 'drift' || task === 'impact' || task === 'memory'
    )
      continue
    const arms: {
      variant: string
      base: string
      callMode?: CallMode
      path?: PairedArm
    }[] = []
    if (baseline === undefined) {
      const paths = pairedArms(task)
      if (paths === undefined) continue
      for (const path of paths) arms.push({ variant: path, base: REPO_ROOT, path })
    } else {
      const baseArms: [string, string][] = [
        ['before', baseline],
        ['after', REPO_ROOT],
      ]
      if (task === 'cli') baseArms.reverse()
      const modes: (CallMode | undefined)[] =
        !config.live && (task === 'drift' || task === 'impact')
          ? requestedCalls === 'both'
            ? ['serial', 'multi']
            : [callModeArg === undefined && task === 'drift' ? 'serial' : requestedCalls]
          : [undefined]
      const multiple = modes.length > 1
      for (const [arm, base] of baseArms) {
        for (const callMode of modes) {
          arms.push({
            variant: multiple ? `${arm}-${callMode}` : arm,
            base,
            ...(callMode === undefined ? {} : { callMode }),
          })
        }
      }
    }
    for (const arm of arms) {
      const { variant, base, path, callMode } = arm
      const armStart = entry === 'paired' ? buildFacts(REPO_ROOT) : undefined
      let row: AttemptSample | undefined
      let fatal: unknown
      try {
        // oxlint-disable-next-line no-await-in-loop -- Attempts share the benchmark's loopback ports.
        row = await attempt(
          variant,
          base,
          task,
          runtime,
          { out, runId, config },
          {
            callMode,
            seed: task === 'drift' ? seed : undefined,
            entry,
            path,
          },
        )
        results.push(row)
      } catch (error) {
        if (config.live || (entry === 'baseline' && !callMode)) fatal = error
        const solveFile = `${task}-${variant}-solve.json`
        const reviewFile = `${task}-${variant}-review.json`
        const artifacts = [solveFile, reviewFile, transcriptFile(task, variant)].filter((file) =>
          fs.existsSync(join(out, file)),
        )
        const solve = artifacts.includes(solveFile) ? savedSolve(out, solveFile) : undefined
        const stage = !solve
          ? 'setup or solve'
          : artifacts.includes(reviewFile)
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
      if (entry === 'paired' && armStart !== undefined) {
        armSnapshots[`${task}/${variant}`] = { start: armStart, end: buildFacts(REPO_ROOT) }
        provenance = sameBuildProvenance(REPO_ROOT, armSnapshots)
      }
      const summary = {
        runId,
        entry,
        mode: config.mode,
        model: config.model,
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
      fs.writeFileSync(
        `${out}/report.txt`,
        reportText({
          rows: results,
          seed: runSeed,
          totals: summary.solveTotals,
          incomplete,
          live: config.live,
          model: config.model,
          provenance,
          entry,
        }),
      )
      if (fatal !== undefined) throw fatal
      if (
        row === undefined ||
        !row.calibrated ||
        !row.pass ||
        (row.callMode !== null && !config.live && row.metrics.solve.callModeSatisfied !== true)
      )
        process.exitCode = 1
    }
  }
  console.log(`Report: ${out}/report.txt`)
}

if (import.meta.main) await main()
