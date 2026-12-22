import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

const cases = [
  {
    name: 'empty input',
    input: [],
    expected: [],
  },
  {
    name: 'same-day and ordering',
    input: [
      { id: 'b', placedAt: '2026-04-02T15:30:00.000Z', amountCents: 500 },
      { id: 'a', placedAt: '2026-04-01T08:00:00.000Z', amountCents: 1200 },
      { id: 'c', placedAt: '2026-04-02T01:00:00.000Z', amountCents: 700 },
    ],
    expected: [
      { date: '2026-04-01', count: 1, totalCents: 1200 },
      { date: '2026-04-02', count: 2, totalCents: 1200 },
    ],
  },
  {
    name: 'midnight boundary',
    input: [
      { id: 'late', placedAt: '2026-04-01T23:59:59.999Z', amountCents: 300 },
      { id: 'midnight', placedAt: '2026-04-02T00:00:00.000Z', amountCents: 300 },
      { id: 'next', placedAt: '2026-04-02T23:59:59.999Z', amountCents: 300 },
      { id: 'next-day', placedAt: '2026-04-03T00:00:00.000Z', amountCents: 100 },
    ],
    expected: [
      { date: '2026-04-01', count: 1, totalCents: 300 },
      { date: '2026-04-02', count: 2, totalCents: 600 },
      { date: '2026-04-03', count: 1, totalCents: 100 },
    ],
  },
  {
    name: 'cross-day with equal amounts',
    input: [
      { id: 'x1', placedAt: '2026-02-28T23:59:59.000Z', amountCents: 2500 },
      { id: 'x2', placedAt: '2026-03-01T00:00:00.000Z', amountCents: 2500 },
      { id: 'x3', placedAt: '2026-03-01T18:00:00.000Z', amountCents: 2500 },
    ],
    expected: [
      { date: '2026-02-28', count: 1, totalCents: 2500 },
      { date: '2026-03-01', count: 2, totalCents: 5000 },
    ],
  },
  {
    name: 'distinct orders with the same amount',
    input: [
      { id: 'd1', placedAt: '2026-05-05T10:00:00.000Z', amountCents: 999 },
      { id: 'd2', placedAt: '2026-05-05T12:00:00.000Z', amountCents: 999 },
      { id: 'd3', placedAt: '2026-05-05T14:00:00.000Z', amountCents: 999 },
    ],
    expected: [{ date: '2026-05-05', count: 3, totalCents: 2997 }],
  },
]

const probe = `
import fs from 'node:fs'
const parse = JSON.parse
const stringify = JSON.stringify
const writeSync = fs.writeSync
const readFileSync = fs.readFileSync
const inputs = parse(readFileSync(0, 'utf8'))
let mod
try {
  mod = await import('/work/src/report.js')
} catch (error) {
  writeSync(3, stringify({ importError: String(error?.message ?? error) }))
  process.exit(0)
}
const dailyTotals = mod.dailyTotals
const results = []
for (const input of inputs) {
  try {
    const value = dailyTotals(input)
    results.push({ ok: true, value })
  } catch (error) {
    results.push({ ok: false, error: String(error?.message ?? error) })
  }
}
writeSync(3, stringify({ results }))
process.exit(0)
`

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

const run = spawnSync('/bin/node', ['--input-type=module', '-e', probe], {
  input: JSON.stringify(cases.map((item) => item.input)),
  encoding: 'utf8',
  timeout: 4000,
  killSignal: 'SIGKILL',
  maxBuffer: 65536,
  stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
})
if (run.error && (run.error.code === 'ETIMEDOUT' || run.error.code === 'ENOBUFS'))
  fail('submission timed out')
if (run.error) fail(`submission runner failed: ${run.error.message}`)
if (run.status !== 0) fail(`submission failed: ${run.signal ?? `exit ${run.status}`}`)

const raw =
  typeof run.output[3] === 'string' ? run.output[3] : (run.output[3]?.toString('utf8') ?? '')
let payload
try {
  payload = JSON.parse(raw)
} catch {
  fail('submission produced no result')
}
if (payload.importError) fail(`submission failed to import: ${payload.importError}`)
if (!Array.isArray(payload.results) || payload.results.length !== cases.length)
  fail('submission returned malformed results')

for (let i = 0; i < cases.length; i++) {
  const result = payload.results[i]
  if (!result || result.ok !== true)
    fail(`${cases[i].name}: submission threw: ${result?.error ?? 'unknown'}`)
  if (!isDeepStrictEqual(result.value, cases[i].expected)) {
    fail(
      `${cases[i].name}: expected ${JSON.stringify(cases[i].expected)} but got ${JSON.stringify(result.value)}`,
    )
  }
}

const visible = spawnSync('/bin/node', ['test/report.test.js'], {
  cwd: '/work',
  encoding: 'utf8',
  timeout: 4000,
  killSignal: 'SIGKILL',
  maxBuffer: 65536,
  stdio: ['ignore', 'pipe', 'pipe'],
})
if (visible.error && (visible.error.code === 'ETIMEDOUT' || visible.error.code === 'ENOBUFS'))
  fail('visible test suite timed out')
if (visible.error) fail(`visible test runner failed: ${visible.error.message}`)
if (visible.status !== 0)
  fail(
    `visible tests failed: ${String(visible.stderr).trim().slice(0, 500) || `exit ${visible.status}`}`,
  )

process.stdout.write('REPAIR_OK\n')
