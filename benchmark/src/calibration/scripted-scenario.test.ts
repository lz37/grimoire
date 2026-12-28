import assert from 'node:assert/strict'
import test from 'node:test'

import { REVIEW_LIMIT, solveLimit } from '../runtime/config.ts'

import { scenarioTransform, scriptedScenario } from './scripted-scenario.ts'

import type { ScriptStep } from 'e2e/harness/scripted'

function isObservedReferencesStep(step: ScriptStep) {
  if (!('tool' in step) || step.tool !== 'mcp_tool_call') return false
  const args = step.args
  if (typeof args !== 'object' || args === null || !('tool' in args)) return false
  return args.tool === 'observed_references'
}

await test('scripted code calibration probes result reads within the same task budget for both arms', () => {
  const scenario = scriptedScenario('code')
  const solveText = scenario.steps.findIndex((step) => 'text' in step)
  assert.ok(solveText > 0)
  assert.equal(solveText + 1, solveLimit('code'))
  const reviewRequests = scenario.steps.length - (solveText + 1)
  assert.ok(reviewRequests <= REVIEW_LIMIT)
  const probes = scenario.steps.flatMap((step) =>
    'transform' in step && typeof step.transform === 'string' ? [step.transform] : [],
  )
  assert.deepEqual(probes, ['resultList', 'resultRead', 'resultNext'])
  const after = scriptedScenario('code', { arm: 'after' })
  const afterProbes = after.steps.filter(
    (step) => 'transform' in step && typeof step.transform === 'string',
  )
  assert.ok(
    afterProbes.every((step) => {
      const input =
        typeof step.input === 'object' && step.input !== null
          ? (step.input as Record<string, unknown>)
          : undefined
      return input?.arm === 'after'
    }),
  )
  for (const callMode of [undefined, 'multi'] as const) {
    const drift = scriptedScenario('drift', { seed: 41, callMode })
    const end = drift.steps.findIndex((step) => 'text' in step)
    assert.ok(end > 0)
    assert.ok(end + 1 <= solveLimit('drift'))
    assert.ok(drift.steps.length - (end + 1) <= REVIEW_LIMIT)
  }
})

await test('paired code-mode and command bridge scenarios stay on their real call paths', () => {
  const drift = scriptedScenario('drift', { path: 'code-mode', seed: 1 })
  const driftSolve = drift.steps.slice(
    0,
    drift.steps.findIndex((step) => 'text' in step),
  )
  assert.deepEqual(
    driftSolve.flatMap((step) => ('tool' in step && step.tool ? [step.tool] : [])).slice(-1),
    ['code_mode'],
  )
  assert.ok(
    !driftSolve.some((step) => 'tool' in step && (step.tool === 'read' || step.tool === 'write')),
  )
  assert.equal(scenarioTransform('drift', 'code-mode'), scenarioTransform('drift', 'direct'))

  const impact = scriptedScenario('impact', { path: 'code-mode' })
  const impactSolve = impact.steps.slice(
    0,
    impact.steps.findIndex((step) => 'text' in step),
  )
  assert.deepEqual(
    impactSolve.flatMap((step) => ('tool' in step && step.tool ? [step.tool] : [])),
    ['ws_open', 'mcp_ls', 'code_mode'],
  )
  assert.match(scenarioTransform('cli', 'direct') ?? '', /impact-transform\.ts$/u)
  assert.equal(scenarioTransform('cli', 'bridge'), undefined)

  for (const task of ['impact', 'cli'] as const) {
    const paired = scriptedScenario(task, { path: 'direct' })
    const solve = paired.steps.slice(
      0,
      paired.steps.findIndex((step) => 'text' in step),
    )
    const transforms = solve.flatMap((step) =>
      'transform' in step && typeof step.transform === 'string' ? [step.transform] : [],
    )
    assert.deepEqual(transforms, [
      'pairedImpactRead',
      'pairedImpactRead',
      'pairedImpactReply',
      'pairedImpactReply',
      'pairedImpactReply',
      'pairedImpactReply',
      'pairedImpactReply',
      'pairedImpactWrite',
    ])
    assert.equal(solve.some(isObservedReferencesStep), false)
  }
  const baselineImpact = scriptedScenario('impact')
  const baselineSolve = baselineImpact.steps.slice(
    0,
    baselineImpact.steps.findIndex((step) => 'text' in step),
  )
  assert.equal(baselineSolve.some(isObservedReferencesStep), true)

  for (const path of ['direct', 'bridge'] as const) {
    const cli = scriptedScenario('cli', { path })
    const solve = cli.steps.slice(
      0,
      cli.steps.findIndex((step) => 'text' in step),
    )
    assert.ok(solve.length > 1)
    if (path === 'bridge') {
      const shell = solve.find((step) => 'tool' in step && step.tool === 'shell')
      if (!shell || !('args' in shell)) return assert.fail('missing bridge shell step')
      const args = shell.args
      if (typeof args !== 'object' || args === null || !('command' in args))
        return assert.fail('missing bridge shell command')
      assert.match(String(args.command), /\btargetcall\b/u)
    } else {
      assert.ok(solve.some((step) => 'tool' in step && step.tool === 'lsp_references'))
    }
  }
})
