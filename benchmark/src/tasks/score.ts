import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

import { object } from 'e2e/harness/arguments'

import { workspaceText } from '../runtime/workspace-files.ts'

import { questions } from './catalog.ts'
import { gradeComputer } from './computer.ts'
import { gradeDrift } from './drift.ts'
import { gradeImpact } from './impact.ts'
import { gradeRepair } from './repair.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { BenchmarkEntry, PairedArm } from '../runtime/config.ts'
import type { Lab } from '../runtime/lab.ts'

import type { GradeVerdict, Task } from './catalog.ts'

export interface GradeOptions {
  readonly entry?: BenchmarkEntry
  readonly path?: PairedArm
}

export async function grade(
  lab: Lab,
  task: Task,
  rows: ToolRow[],
  options: GradeOptions = {},
): Promise<GradeVerdict> {
  const { work, dir, box } = lab
  if (task === 'drift') {
    if (lab.workB === undefined) throw new Error('Drift grading needs the peer workspace')
    return gradeDrift(dir, work, lab.workB, rows, { path: options.path })
  }
  if (task === 'impact') return gradeImpact(work, rows)
  if (task === 'cli' && options.entry === 'paired') {
    const verdict = gradeImpact(work, rows)
    return { ...verdict, criterion: `command bridge: ${verdict.criterion}` }
  }
  if (task === 'repair') return gradeRepair(box, dir, work)
  const source = `${questions}/${task}`
  const done = rows.filter((row) => row.status === 'completed')
  if (task === 'code') {
    const output = workspaceText(`${work}/price.mjs`)
    return {
      pass: output !== undefined && checkCode(box, dir, output),
      output,
      criterion: '6 price cases',
    }
  }
  if (task === 'cli') {
    const output = workspaceText(`${work}/report.txt`)
    const ran = done.some(
      (row) =>
        row.tool === 'shell' &&
        object(row.input) &&
        typeof row.input.command === 'string' &&
        row.input.command.includes('|') &&
        row.result.startsWith('[exit 0]'),
    )
    const pass =
      ran &&
      output === workspaceText(`${source}/expected.txt`) &&
      workspaceText(`${work}/access.log`) === workspaceText(`${source}/access.log`)
    return { pass, output, criterion: 'pipeline, exact top 3, original log intact' }
  }
  return gradeComputer(workspaceText(`${dir}/submit/locker`)?.trim(), rows)
}

// Never execute a model submission in the runner, or import its other files.
function checkCode(box: string[], dir: string, submission: string): boolean {
  fs.writeFileSync(`${dir}/grading/price.mjs`, submission)
  fs.copyFileSync(`${questions}/code/check.mjs`, `${dir}/grading/check.mjs`)
  const test = spawnSync(
    'bwrap',
    [...box, '--ro-bind', `${dir}/grading`, '/work', '/bin/node', '/work/check.mjs'],
    {
      env: { PATH: process.env.PATH },
      timeout: 3000,
      killSignal: 'SIGKILL',
      maxBuffer: 16384,
      encoding: 'utf8',
    },
  )
  if (
    test.error &&
    'code' in test.error &&
    (test.error.code === 'ETIMEDOUT' || test.error.code === 'ENOBUFS')
  )
    return false
  if (test.error || (test.status !== 0 && test.stderr.startsWith('bwrap:')))
    throw test.error ?? new Error(test.stderr)
  return test.status === 0 && test.stdout.trim() === '[42.5,50,50.05,90,119.99,28.33]'
}
