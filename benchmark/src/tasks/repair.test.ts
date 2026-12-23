import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { questions } from './catalog.ts'
import { gradeRepair } from './repair.ts'

function sandbox(): string[] {
  const node = fs.realpathSync(process.execPath)
  const closure = execFileSync('nix-store', ['-qR', node], { encoding: 'utf8' }).trim().split('\n')
  return [
    '--unshare-all',
    '--unshare-user',
    '--new-session',
    '--die-with-parent',
    '--disable-userns',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/tmp/home',
    '--setenv',
    'HOME',
    '/tmp/home',
    '--setenv',
    'LC_ALL',
    'C',
    '--setenv',
    'PATH',
    '/bin',
    ...closure.flatMap((p) => ['--ro-bind', p, p]),
    '--symlink',
    node,
    '/bin/node',
    '--symlink',
    '/bin',
    '/usr/bin',
  ]
}

const box = sandbox()
const project = path.join(questions, 'repair', 'project')

function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-repair-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const work = path.join(dir, 'work')
  fs.cpSync(project, work, { recursive: true })
  return { dir, work }
}

function replaceOrderFilter(work: string, from: string, to: string) {
  const file = path.join(work, 'src/orders.js')
  const source = fs.readFileSync(file, 'utf8')
  assert.ok(source.includes(from))
  fs.writeFileSync(file, source.replace(from, to))
}

const originalFilter = 'return time >= start && time <= end'

await test('original project fails on the midnight boundary', (t) => {
  const { dir, work } = fixture(t)
  const verdict = gradeRepair(box, dir, work)
  assert.equal(verdict.pass, false)
  assert.match(verdict.detail, /midnight boundary/u)
})

await test('correct half-open UTC fix passes', (t) => {
  const { dir, work } = fixture(t)
  replaceOrderFilter(work, originalFilter, 'return time >= start && time < end')
  const verdict = gradeRepair(box, dir, work)
  assert.equal(verdict.pass, true, verdict.detail)
  assert.deepEqual(verdict.changedFiles, ['src/orders.js'])
  assert.equal(verdict.exitCode, 0)
})

await test('boundary fix that drops midnight orders fails', (t) => {
  const { dir, work } = fixture(t)
  replaceOrderFilter(work, originalFilter, 'return time > start && time < end')
  const verdict = gradeRepair(box, dir, work)
  assert.equal(verdict.pass, false)
  assert.match(verdict.detail, /midnight boundary/u)
})

await test('tampered tests, input, or dependencies fail despite a correct fix', (t) => {
  const tampered = [
    (work: string) => fs.appendFileSync(path.join(work, 'test/report.test.js'), '\n// edited\n'),
    (work: string) => fs.writeFileSync(path.join(work, 'data/sample.json'), '[]\n'),
    (work: string) => fs.appendFileSync(path.join(work, 'package.json'), '\n'),
    (work: string) => fs.mkdirSync(path.join(work, 'node_modules')),
    (work: string) => fs.mkdirSync(path.join(work, 'src', 'node_modules')),
    (work: string) => fs.unlinkSync(path.join(work, 'test/report.test.js')),
  ]
  for (const tamper of tampered) {
    const { dir, work } = fixture(t)
    replaceOrderFilter(work, originalFilter, 'return time >= start && time < end')
    tamper(work)
    const verdict = gradeRepair(box, dir, work)
    assert.equal(verdict.pass, false)
    assert.match(verdict.detail, /frozen/u)
  }
})
