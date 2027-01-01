import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { impactSubmission } from './impact-files.ts'

const answer = '{"references":[]}\n'

interface Fixture {
  readonly dir: string
  readonly source: string
  readonly work: string
}

function fixture(t: { after(fn: () => void): void }): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-impact-files-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'source')
  fs.mkdirSync(path.join(source, 'src'), { recursive: true })
  fs.writeFileSync(path.join(source, '.mcp.json'), '{}\n')
  fs.writeFileSync(path.join(source, 'src', 'registry.mjs'), 'export const OWNER_KEY = 1\n')
  fs.writeFileSync(
    path.join(source, 'src', 'consumer.mjs'),
    "import { OWNER_KEY } from './registry.mjs'\n",
  )
  const work = path.join(dir, 'work')
  fs.cpSync(source, work, { recursive: true })
  fs.writeFileSync(path.join(work, 'impact.json'), answer)
  return { dir, source, work }
}

await test('returns impact.json only for a pristine bounded submission', (t) => {
  const { source, work } = fixture(t)
  const output = impactSubmission(work, source, 1024)
  assert.ok(Buffer.isBuffer(output))
  assert.equal(output.toString('utf8'), answer)
  assert.match(String(impactSubmission(work, source, answer.length - 1)), /oversized/u)
  assert.equal(impactSubmission(work, source, -1), 'invalid grading limit')
  assert.equal(impactSubmission(work, source, Number.POSITIVE_INFINITY), 'invalid grading limit')
})

await test('rejects changed, missing, extra, linked, nonregular, and oversized submissions', (t) => {
  const rejects = (mutate: (files: Fixture) => void) => {
    const files = fixture(t)
    mutate(files)
    assert.equal(typeof impactSubmission(files.work, files.source, 1024), 'string')
  }

  rejects(({ work }) => fs.writeFileSync(path.join(work, 'src', 'registry.mjs'), 'changed\n'))
  rejects(({ work }) => fs.rmSync(path.join(work, 'src', 'consumer.mjs')))
  rejects(({ work }) => fs.writeFileSync(path.join(work, 'extra.txt'), 'extra\n'))
  rejects(({ work }) => fs.mkdirSync(path.join(work, 'empty')))
  rejects(({ work }) => {
    fs.rmSync(path.join(work, 'src'), { recursive: true })
    fs.symlinkSync(path.join(work, '..', 'source', 'src'), path.join(work, 'src'))
  })
  rejects(({ dir, work }) => {
    const leaf = path.join(work, 'src', 'consumer.mjs')
    const outside = path.join(dir, 'outside.mjs')
    fs.writeFileSync(outside, fs.readFileSync(leaf))
    fs.rmSync(leaf)
    fs.symlinkSync(outside, leaf)
  })
  rejects(({ dir, work }) => {
    const leaf = path.join(work, 'src', 'consumer.mjs')
    const outside = path.join(dir, 'outside.mjs')
    fs.writeFileSync(outside, fs.readFileSync(leaf))
    fs.rmSync(leaf)
    fs.linkSync(outside, leaf)
  })
  rejects(({ dir, work }) => {
    const outside = path.join(dir, 'outside.json')
    fs.writeFileSync(outside, answer)
    fs.rmSync(path.join(work, 'impact.json'))
    fs.symlinkSync(outside, path.join(work, 'impact.json'))
  })
  rejects(({ work }) => {
    fs.rmSync(path.join(work, 'src', 'consumer.mjs'))
    execFileSync('mkfifo', [path.join(work, 'src', 'consumer.mjs')])
  })
  rejects(({ work }) => fs.writeFileSync(path.join(work, 'impact.json'), 'x'.repeat(1025)))

  const linked = fixture(t)
  const link = path.join(linked.dir, 'work-link')
  fs.symlinkSync(linked.work, link)
  assert.equal(impactSubmission(link, linked.source, 1024), 'workspace is missing or unsafe')
  const file = path.join(linked.dir, 'work-file')
  fs.writeFileSync(file, answer)
  assert.equal(impactSubmission(file, linked.source, 1024), 'workspace is missing or unsafe')
})

const countDescriptors = () => fs.readdirSync('/proc/self/fd').length

await test('closes descriptors on success and on failure inside an approved directory', (t) => {
  const ok = fixture(t)
  const bad = fixture(t)
  fs.writeFileSync(path.join(bad.work, 'src', 'extra.txt'), 'extra\n')
  const before = countDescriptors()
  try {
    for (let index = 0; index < 32; index += 1) {
      assert.ok(Buffer.isBuffer(impactSubmission(ok.work, ok.source, 1024)))
      assert.equal(impactSubmission(bad.work, bad.source, 1024), 'unexpected entry in workspace')
    }
  } finally {
    assert.equal(countDescriptors(), before)
  }
})
