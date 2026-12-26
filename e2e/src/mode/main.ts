import fs from 'node:fs'
import path from 'node:path'

import { REPO_ROOT } from '../harness/context.ts'
import { runSync } from '../harness/process.ts'
import { ensureIdentity, sigilUrl, writeNodeConfig, writeProfile } from '../harness/profile.ts'

import { CONTEXT, NODES, SIGIL_PORT } from './config.ts'
import { headlessPatchBody, writePatch, writeStandardPatch } from './patch.ts'
import { runScenario } from './runner.ts'
import { SCENARIOS } from './scenarios.ts'

import type { Check } from './scenario.ts'

const GENERATOR = 'e2e/src/mode/main.ts'

interface ScenarioRecord {
  readonly id: string
  readonly pass: boolean
  readonly assertions: number
  readonly failed?: readonly string[]
  readonly error?: string
  readonly durationMs: number
  readonly logDir: string
}

/** The headless profile this harness boots, and the no-plugin baseline. */
function setupDshHome(): void {
  writeProfile({
    dshHome: CONTEXT.dshHome,
    name: 'headless',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
    generator: GENERATOR,
    patchBody: headlessPatchBody(),
    linkPlugin: true,
  })
  writeProfile({
    dshHome: CONTEXT.dshHome,
    name: 'standard',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
    generator: GENERATOR,
    patchBody: '[]\n',
    linkPlugin: false,
  })
}

async function versionOf(command: string): Promise<string> {
  try {
    const result = await runSync(command, ['--version'])
    return (
      (result.stdout.trim() || result.stderr.trim() || 'unknown').split('\n').at(-1) ?? 'unknown'
    )
  } catch {
    return 'unknown'
  }
}

/**
 * Run the selected scenarios and return the process exit code.
 *
 * The suite's entry logic: profiles, identities, the scenario loop, and the
 * summary a run leaves behind.
 */
export async function run(): Promise<number> {
  const only = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
  const known = new Set(SCENARIOS.map((scenario) => scenario.id))
  const unknown = only.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new Error(`unknown scenario(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`)
  }
  fs.mkdirSync(CONTEXT.logRoot, { recursive: true })
  setupDshHome()

  const startedAt = new Date().toISOString()
  const commit = await runSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT })
    .then((result) => result.stdout.trim())
    .catch(() => 'unknown')
  const dshVersion = await versionOf(CONTEXT.dsh)
  const weavedVersion = await versionOf(CONTEXT.weaved)

  const url = sigilUrl(SIGIL_PORT)
  const keys: Record<string, string> = {}
  for (const node of Object.values(NODES)) {
    // oxlint-disable-next-line no-await-in-loop -- Provision identities and configs in fixture order.
    keys[node.alias] = await ensureIdentity(node, CONTEXT.weaved, url)
    writeNodeConfig(node, {
      url,
      description: `field e2e node ${node.alias}`,
      machine: 'e2e-lab',
    })
  }
  writePatch(keys)
  writeStandardPatch()

  let failures = 0
  const records: ScenarioRecord[] = []
  for (const scenario of SCENARIOS) {
    if (only.length > 0 ? !only.includes(scenario.id) : scenario.live) continue
    const started = Date.now()
    try {
      // oxlint-disable-next-line no-await-in-loop -- Scenarios share ports and fixture roots.
      const ctx = await runScenario(scenario, keys)
      // oxlint-disable-next-line no-await-in-loop -- Check evidence before the next scenario reseeds the fixtures.
      const checks: Check[] = await scenario.check(ctx)
      // The scripted turn must have consumed exactly its steps and ended on the
      // text it was given: an exhausted script means a tool call produced an
      // extra model turn nobody planned for.
      const expected = scenario.live
        ? undefined
        : scenario.steps.findLast((step) => step.text)?.text
      if (expected !== undefined) {
        checks.unshift([
          ctx.text === expected,
          `turn ended with ${JSON.stringify(expected)} (got ${JSON.stringify(ctx.text)})`,
        ])
      }
      const failed = checks.filter(([ok]) => !ok)
      records.push({
        id: scenario.id,
        pass: failed.length === 0,
        assertions: checks.length,
        failed: failed.map(([, detail]) => detail),
        durationMs: Date.now() - started,
        logDir: ctx.logDir,
      })
      if (failed.length === 0) {
        process.stdout.write(`PASS ${scenario.id} (${checks.length} checks)\n`)
      } else {
        failures += 1
        process.stdout.write(`FAIL ${scenario.id} (${failed.length}/${checks.length} failed)\n`)
        for (const [, detail] of failed) process.stdout.write(`     - ${detail}\n`)
        process.stdout.write(`     logs: ${path.join(CONTEXT.logRoot, scenario.id)}\n`)
      }
    } catch (error) {
      failures += 1
      records.push({
        id: scenario.id,
        pass: false,
        assertions: 0,
        error: error instanceof Error ? (error.stack ?? String(error)) : String(error),
        durationMs: Date.now() - started,
        logDir: path.join(CONTEXT.logRoot, scenario.id),
      })
      process.stdout.write(`FAIL ${scenario.id} (harness error)\n`)
      process.stdout.write(
        `     - ${error instanceof Error ? (error.stack ?? String(error)) : String(error)}\n`,
      )
    }
  }

  const summary = {
    runId: CONTEXT.runId,
    commit,
    dsh: dshVersion,
    weaved: weavedVersion,
    startedAt,
    finishedAt: new Date().toISOString(),
    root: CONTEXT.runRoot,
    scenarios: records,
  }
  fs.writeFileSync(
    path.join(CONTEXT.logRoot, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
  )
  process.stdout.write(`\nartifacts: ${CONTEXT.logRoot}\n`)

  process.stdout.write(
    failures === 0 ? 'all scenarios passed\n' : `${failures} scenario(s) failed\n`,
  )
  return failures === 0 ? 0 : 1
}
