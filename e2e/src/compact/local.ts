import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PACKAGE_ROOT, REPO_ROOT } from '../harness/context.ts'
import { runSync } from '../harness/process.ts'

import { localClassifyScenario } from './local-classify.ts'
import { localCommandsScenario } from './local-commands.ts'
import { localConfigScenario } from './local-config.ts'
import { localExplicitScenario } from './local-explicit.ts'
import { localMinimalScenario } from './local-minimal.ts'
import { localPressureCodexScenario } from './local-pressure-codex.ts'
import { localPressureScenario } from './local-pressure.ts'
import { localSnapScenario } from './local-snap.ts'
import { localStrictScenario } from './local-strict.ts'
import { localSummaryScenario } from './local-summary.ts'

import type { Check } from './assertions.ts'
import type { LocalContext, LocalScenario } from './local-kit.ts'

export const LOCAL_SCENARIOS: readonly LocalScenario[] = [
  localClassifyScenario,
  localCommandsScenario,
  localConfigScenario,
  localExplicitScenario,
  localMinimalScenario,
  localPressureScenario,
  localPressureCodexScenario,
  localSnapScenario,
  localStrictScenario,
  localSummaryScenario,
]

interface RunPaths {
  readonly runId: string
  readonly runRoot: string
  readonly logRoot: string
}

function paths(): RunPaths {
  const runId =
    process.env.GRIMOIRE_E2E_LOCAL_RUN_ID ?? new Date().toISOString().replace(/[:.]/gu, '-')
  const outRoot = process.env.GRIMOIRE_E2E_OUT ?? path.join(PACKAGE_ROOT, '.artifacts')
  return {
    runId,
    runRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-compact-local-e2e-')),
    logRoot: path.join(outRoot, 'compact-local', runId),
  }
}

function usage(): string {
  return [
    'Usage: node e2e/src/compact/local.ts [--list] [--keep-root] [scenario-id...]',
    '',
    'Runs offline local-compaction scenarios against a real dsh stdio process and',
    'an ephemeral loopback Responses provider (no real model, no shared port, no',
    'personal profiles or credentials).',
    '',
    'Environment:',
    '  DSH_BIN                       dsh executable (default: dsh)',
    '  GRIMOIRE_E2E_LOCAL_RUN_ID     artifact run id (default: UTC timestamp)',
    '  GRIMOIRE_E2E_OUT              artifact root (default: e2e/.artifacts)',
    '  COMPACT_KEEP_ROOT=1           keep the temporary dsh HOME/profile root',
    '',
    'Scenarios:',
    ...LOCAL_SCENARIOS.map((scenario) => `  ${scenario.id.padEnd(30)} ${scenario.description}`),
  ].join('\n')
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage())
    return 0
  }
  if (argv.includes('--list')) {
    for (const scenario of LOCAL_SCENARIOS) console.log(scenario.id)
    return 0
  }
  const keepRoot = argv.includes('--keep-root') || process.env.COMPACT_KEEP_ROOT === '1'
  const selectedIds = argv.filter((arg) => !arg.startsWith('--'))
  const selected: readonly LocalScenario[] =
    selectedIds.length === 0
      ? LOCAL_SCENARIOS
      : LOCAL_SCENARIOS.filter((scenario) => selectedIds.includes(scenario.id))
  if (selected.length === 0) {
    console.error(`unknown scenario id(s): ${selectedIds.join(', ')}`)
    console.error(usage())
    return 2
  }
  if (selected.length !== selectedIds.length) {
    const known = new Set(LOCAL_SCENARIOS.map((scenario) => scenario.id))
    for (const id of selectedIds) {
      if (!known.has(id)) console.error(`warning: unknown scenario id ignored: ${id}`)
    }
  }

  const dsh = process.env.DSH_BIN ?? 'dsh'
  const pluginLib = path.join(REPO_ROOT, 'packages', 'dsh-modify-memory', 'lib')
  const entries = [path.join(pluginLib, 'index.js'), path.join(pluginLib, 'native', 'index.js')]
  const missingEntry = entries.find((entry) => !fs.existsSync(entry))
  if (missingEntry !== undefined) {
    console.error(
      [
        `Missing built plugin entry: ${missingEntry}`,
        'Build dsh-modify-memory before running this runner: pnpm --filter dsh-modify-memory build',
        '(The main integrator owns builds; the runner itself runs no build.)',
      ].join('\n'),
    )
    return 1
  }
  const version = await runSync(dsh, ['--version'], {
    env: { PATH: process.env.PATH, HOME: os.tmpdir() },
    timeout: 15_000,
  })
  if (version.code !== 0) {
    console.error(`cannot execute dsh (${dsh}): ${version.stderr.trim()}`)
    return 1
  }

  const run = paths()
  fs.mkdirSync(run.logRoot, { recursive: true })
  console.log(`compact local e2e run ${run.runId}`)
  console.log(`  dsh: ${version.stdout.trim()} (${dsh})`)
  console.log(`  artifacts: ${run.logRoot}`)
  let failedScenarios = 0
  try {
    for (const scenario of selected) {
      const root = path.join(run.runRoot, scenario.id)
      const logDir = path.join(run.logRoot, scenario.id)
      fs.mkdirSync(root, { recursive: true })
      fs.mkdirSync(logDir, { recursive: true })
      const context: LocalContext = { root, logDir, dsh }
      console.log(`\n== ${scenario.id}: ${scenario.description}`)
      let checks: Check[]
      try {
        // oxlint-disable-next-line no-await-in-loop -- Scenarios share ports and fixture roots; run one at a time.
        checks = await scenario.run(context)
      } catch (error) {
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
        checks = [[false, `scenario threw: ${detail}`]]
      }
      let scenarioFailed = false
      for (const [ok, detail] of checks) {
        if (!ok) scenarioFailed = true
        console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${detail}`)
      }
      fs.writeFileSync(
        path.join(logDir, 'checks.json'),
        `${JSON.stringify(
          checks.map(([ok, detail]) => ({ ok, detail })),
          null,
          2,
        )}\n`,
      )
      if (scenarioFailed) failedScenarios += 1
      console.log(`  ${scenarioFailed ? 'FAILED' : 'passed'} (${String(checks.length)} checks)`)
    }
  } finally {
    if (!keepRoot) fs.rmSync(run.runRoot, { recursive: true, force: true })
    else console.log(`kept temporary root: ${run.runRoot}`)
  }
  console.log(
    `\n${String(selected.length - failedScenarios)}/${String(selected.length)} scenarios passed; artifacts: ${run.logRoot}`,
  )
  return failedScenarios === 0 ? 0 : 1
}

const code = await main()
process.exitCode = code
