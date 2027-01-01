import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { questions } from './catalog.ts'

const source = path.join(questions, 'repair')
const maxFile = 256 * 1024
const maxTotal = 2 * 1024 * 1024
const maxFiles = 128

function loadFrozen(): Record<string, string> {
  const value: unknown = JSON.parse(fs.readFileSync(path.join(source, 'frozen.json'), 'utf8'))
  if (
    typeof value !== 'object' ||
    value === null ||
    !('files' in value) ||
    typeof value.files !== 'object' ||
    value.files === null ||
    Array.isArray(value.files)
  )
    throw new Error('Invalid repair frozen manifest')
  const files: Record<string, string> = {}
  for (const [name, hash] of Object.entries(value.files)) {
    if (typeof hash !== 'string') throw new Error('Invalid repair frozen hash')
    files[name] = hash
  }
  return files
}

const frozen = loadFrozen()

function regularFile(name: string): Buffer | undefined {
  const info = fs.lstatSync(name, { throwIfNoEntry: false })
  if (!info?.isFile() || info.size > maxFile) return undefined
  const fd = fs.openSync(
    name,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const buf = Buffer.alloc(info.size + 1)
    const n = fs.readSync(fd, buf)
    return n === info.size ? buf.subarray(0, n) : undefined
  } finally {
    fs.closeSync(fd)
  }
}

const project = path.join(source, 'project')
const seedFiles = fs
  .readdirSync(project, { recursive: true, encoding: 'utf8' })
  .filter((name) => fs.statSync(path.join(project, name)).isFile())

// Compare the bytes actually mounted into the judge, never a second read of the live submission.
function snapshot(work: string, target: string): string[] | undefined {
  fs.rmSync(target, { recursive: true, force: true })
  fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  const missing = new Set(seedFiles)
  const changed: string[] = []
  let entries = 0
  let total = 0
  function copy(dir: string): boolean {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++entries > maxFiles || entry.name === 'node_modules') return false
      const from = path.join(dir, entry.name)
      const name = path.relative(work, from)
      const to = path.join(target, name)
      if (entry.isDirectory()) {
        fs.mkdirSync(to)
        if (!copy(from)) return false
        continue
      }
      if (!entry.isFile()) return false
      const data = regularFile(from)
      if (!data) return false
      total += data.length
      if (total > maxTotal) return false
      const original = missing.delete(name)
      if (!original || !data.equals(fs.readFileSync(path.join(project, name)))) changed.push(name)
      if (
        Object.hasOwn(frozen, name) &&
        createHash('sha256').update(data).digest('hex') !== frozen[name]
      )
        return false
      fs.writeFileSync(to, data)
    }
    return true
  }
  if (!copy(work) || Object.keys(frozen).some((name) => missing.has(name))) return undefined
  changed.push(...missing)
  changed.sort()
  return changed
}

export interface RepairVerdict {
  pass: boolean
  output: string | undefined
  criterion: string
  detail: string
  changedFiles?: string[]
  exitCode?: number | null
}

const criterion = 'fresh UTC cases, pristine frozen tests/input/manifest, sandboxed submission'

export function gradeRepair(box: readonly string[], dir: string, work: string): RepairVerdict {
  const snapshotDir = path.join(dir, 'grading', 'repair-work')
  const changedFiles = snapshot(work, snapshotDir)
  if (!changedFiles)
    return {
      pass: false,
      output: undefined,
      criterion,
      detail: 'frozen tests, sample input or dependencies changed, or unsafe submission',
    }
  const script = fs.readFileSync(path.join(source, 'check.mjs'), 'utf8')
  const test = spawnSync(
    'bwrap',
    [
      ...box,
      '--ro-bind',
      snapshotDir,
      '/work',
      '--chdir',
      '/work',
      '/bin/node',
      '--input-type=module',
    ],
    {
      input: script,
      env: { PATH: process.env.PATH },
      timeout: 9000,
      killSignal: 'SIGKILL',
      maxBuffer: 65_536,
      encoding: 'utf8',
    },
  )
  const evidence = { changedFiles, exitCode: test.status, criterion }
  const fail = (detail: string): RepairVerdict => ({
    ...evidence,
    pass: false,
    output: undefined,
    detail,
  })
  if (
    test.error &&
    'code' in test.error &&
    (test.error.code === 'ETIMEDOUT' || test.error.code === 'ENOBUFS')
  )
    return fail('repair grader timed out')
  if (test.error || (test.status !== 0 && test.stderr.startsWith('bwrap:')))
    throw test.error ?? new Error(test.stderr)
  if (test.status === 0 && test.stdout.trim() === 'REPAIR_OK') {
    return {
      pass: true,
      output: 'REPAIR_OK',
      ...evidence,
      detail: 'independent cases and visible tests passed',
    }
  }
  return fail(test.stderr.trim().slice(0, 500) || `grader exit ${String(test.status)}`)
}
