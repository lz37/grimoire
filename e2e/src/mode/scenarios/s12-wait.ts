import { isResultPath, parseFinishedJobNotice } from '../../harness/result-hints.ts'
import { messageText } from '../../harness/scripted.ts'
import { lastMessages } from '../../harness/surface.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s12Wait: Scenario = {
  id: 's12-wait',
  task: 'wait for jobs and read job metadata',
  nodes: ['a'],
  steps: [
    { tool: 'set_default_target', args: { target: `node:${NODES.a.alias}` } },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: "printf 'waited\\n'",
        description: 'wait demo',
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
    // The short job finishes while the scripted model is still deciding; the
    // wait must observe the terminal record rather than a stale running row.
    {
      delay_ms: 500,
      tool: 'wait',
      args: {
        jobs: [{ target: `node:${NODES.a.alias}`, id: '$JOB_ID' }],
        mode: 'all',
        timeout_ms: 5000,
      },
    },
    { tool: 'job_ls', args: {} },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: 'sleep 30',
        description: 'long wait demo',
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
    { tool: 'job_ls', args: {} },
    {
      tool: 'wait',
      args: {
        jobs: [{ target: `node:${NODES.a.alias}`, id: '$JOB_ID' }],
        mode: 'all',
        timeout_ms: 200,
      },
    },
    // Keep the timed-out job alive as a guard. job.wait can observe a terminal
    // record before its separate completion notice reaches the host.
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: "sleep 0.3; printf 'notice\\n'",
        description: 'notice wait demo',
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
    {
      tool: 'wait',
      args: {
        jobs: [{ id: '$JOB_ID' }, { id: '$GUARD_ID' }],
        mode: 'all',
        timeout_ms: 5000,
      },
    },
    { tool: 'read', args: '$FINISHED_JOB' },
    { tool: 'job_kill', args: { id: '$GUARD_ID' } },
    { delay_ms: 500, tool: 'job_ls', args: {} },
    // The list above already reported this record terminal, and a terminal
    // record never becomes running again, so this kill sees `already-finished`.
    { tool: 'job_kill', args: { id: '$JOB_ID' } },
    { text: 'wait complete' },
  ],
  check({ rows, logDir }) {
    const [
      ,
      firstJob,
      firstWait,
      list,
      secondJob,
      listSecond,
      secondWait,
      noticeJob,
      noticeWait,
      output,
      kill,
      listNotice,
      alreadyFinished,
    ] = rows
    const checks: Check[] = []
    checks.push([
      firstJob.result.includes('started'),
      `the first background job started: ${firstJob.result}`,
    ])
    checks.push([
      firstWait.result.includes('[ready]') &&
        firstWait.result.includes('(completed)') &&
        firstWait.result.includes(`node:${NODES.a.alias}`),
      `wait returns once the short job is terminal: ${firstWait.result.slice(0, 400)}`,
    ])
    checks.push([
      list.result.includes('wait demo'),
      `job list renders the first job's description: ${list.result.slice(0, 500)}`,
    ])
    checks.push([
      secondJob.result.includes('started'),
      `the long background job started: ${secondJob.result}`,
    ])
    checks.push([
      listSecond.result.includes('long wait demo'),
      `job list renders the second job's description: ${listSecond.result.slice(0, 500)}`,
    ])
    checks.push([
      secondWait.result.includes('[timeout]') &&
        secondWait.result.includes('pending jobs:') &&
        secondWait.result.includes(`node:${NODES.a.alias}`),
      `a short wait returns pending without stopping the job: ${secondWait.result.slice(0, 500)}`,
    ])
    const longId = /started (\S+)/u.exec(secondJob.result)?.[1]
    checks.push([
      longId !== undefined && kill.result.startsWith(`cancellation requested for ${longId}`),
      `the pending job is still killable after the wait: ${kill.result}`,
    ])
    checks.push([
      noticeJob.result.includes('started'),
      `the notice job started: ${noticeJob.result}`,
    ])
    const pending = noticeWait.result.split('\n').find((line) => line.startsWith('pending jobs:'))
    const target = `node:${NODES.a.alias}`
    checks.push([
      noticeWait.result.includes('[message]') &&
        longId !== undefined &&
        pending?.includes(JSON.stringify({ target, id: longId })) === true,
      `a completion advisory interrupts the wait with the long job pending: ${noticeWait.result.slice(0, 500)}`,
    ])
    const noticeId = /started (\S+)/u.exec(noticeJob.result)?.[1]
    const notice = lastMessages(logDir, 's12-wait', false)
      .filter((message) => message.role === 'user')
      .map((message) => parseFinishedJobNotice(messageText(message)))
      .find((hint) => hint !== undefined && hint.jobId === noticeId)
    const outputInput =
      typeof output.input === 'object' && output.input !== null ? output.input : undefined
    checks.push([
      noticeId !== undefined &&
        notice !== undefined &&
        notice.target === 'result' &&
        isResultPath(notice.path) &&
        notice.path !== noticeId &&
        outputInput !== undefined &&
        'target' in outputInput &&
        outputInput.target === notice.target &&
        'path' in outputInput &&
        outputInput.path === notice.path &&
        'selector' in outputInput &&
        JSON.stringify(outputInput.selector) === JSON.stringify(notice.selector) &&
        output.result.trim() === '1:notice',
      `copying the notice's result path reads the completed job: ${output.result.slice(0, 300)}`,
    ])
    checks.push([
      noticeId !== undefined &&
        listNotice.result.includes('notice wait demo') &&
        listNotice.result.includes(`| ${noticeId} | completed |`) &&
        !listNotice.result.includes('| running |'),
      `the interrupted job still completed after the wait: ${listNotice.result.slice(0, 500)}`,
    ])
    checks.push([
      noticeId !== undefined &&
        alreadyFinished.result.includes(`${noticeId} had already finished; nothing was signalled`),
      `a job that already settled reports no signal: ${alreadyFinished.result}`,
    ])
    return checks
  },
}
