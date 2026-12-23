import assert from 'node:assert/strict'
import test from 'node:test'

import { REVIEW_LIMIT, solveLimit } from '../runtime/config.ts'

import { scriptedScenario } from './scripted-scenario.ts'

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
