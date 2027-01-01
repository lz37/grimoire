import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { dailyTotals } from '../src/report.js'

const sample = JSON.parse(fs.readFileSync(new URL('../data/sample.json', import.meta.url), 'utf8'))

await test('sample report counts each order on its UTC day', () => {
  assert.deepEqual(dailyTotals(sample), [
    { date: '2026-03-01', count: 1, totalCents: 1250 },
    { date: '2026-03-02', count: 2, totalCents: 2050 },
  ])
})

await test('same-day orders are summed', () => {
  assert.deepEqual(
    dailyTotals([
      { id: 'a', placedAt: '2026-03-05T10:00:00.000Z', amountCents: 100 },
      { id: 'b', placedAt: '2026-03-05T11:00:00.000Z', amountCents: 250 },
    ]),
    [{ date: '2026-03-05', count: 2, totalCents: 350 }],
  )
})

await test('empty input returns no rows', () => {
  assert.deepEqual(dailyTotals([]), [])
})
