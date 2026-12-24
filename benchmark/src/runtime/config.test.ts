import assert from 'node:assert/strict'
import test from 'node:test'

import { benchmarkConfig } from './config.ts'

await test('live response overrides are scoped to one task and do not persist across runs', () => {
  const defaults = benchmarkConfig({}, ['--live']).maxTokens
  const env = { BENCH_MAX_TOKENS_IMPACT: '8192', BENCH_MAX_TOKENS_CODE: '1' }
  const live = benchmarkConfig(env, ['--live'])
  assert.deepEqual(live.maxTokens, { ...defaults, impact: 8192, code: 1 })
  assert.deepEqual(benchmarkConfig({}, ['--live']).maxTokens, defaults)
  assert.deepEqual(benchmarkConfig(env, []).maxTokens, benchmarkConfig({}, []).maxTokens)
})

await test('invalid response limits cannot fall back to a different spending cap', () => {
  for (const value of ['', '0', '-1', '1.5', '1e3', '8193', '2048x']) {
    assert.throws(
      () => benchmarkConfig({ BENCH_MAX_TOKENS_DRIFT: value }, ['--live']),
      /BENCH_MAX_TOKENS_DRIFT/u,
    )
  }
})
