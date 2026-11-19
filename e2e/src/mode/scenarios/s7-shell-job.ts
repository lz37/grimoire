import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s7ShellJob: Scenario = {
  id: 's7-shell-job',
  task: 'shell and jobs',
  nodes: ['a'],
  steps: [
    { tool: 'set_default_target', args: { target: `node:${NODES.a.alias}` } },
    {
      tool: 'shell',
      args: { workdir: ROOT_A, command: "printf 'fg-ok\\n'", shell: 'bash', timeout: 30000 },
    },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: 'for i in 1 2 3; do echo bg-$i; sleep 0.2; done; sleep 30',
        description: 'bg demo',
        run_in_background: true,
        timeout: 30000,
      },
    },
    { delay_ms: 1200, tool: 'result_read', args: { id: '$JOB_ID', selector: ['-200'] } },
    { tool: 'job_ls', args: {} },
    { tool: 'job_kill', args: { id: '$JOB_ID' } },
    { delay_ms: 300, tool: 'job_ls', args: {} },
    { text: 'shell complete' },
  ],
  check({ rows }) {
    const [, foreground, background, output, list, kill, listAfter] = rows
    const checks: Check[] = []
    checks.push([
      foreground.result.includes('[exit 0]') && foreground.result.includes('fg-ok'),
      `foreground shell: ${foreground.result}`,
    ])
    const jobId = /started (\S+)/u.exec(background.result)?.[1]
    checks.push([
      jobId !== undefined &&
        !jobId.includes(':') &&
        background.result.includes(
          `read with result_read { target: "node:${NODES.a.alias}", id: "${jobId}"`,
        ),
      `background start returns a bare result id plus how to read it: ${background.result}`,
    ])
    checks.push([
      output.result.includes('bg-1') && output.result.includes('bg-2'),
      `a job's output is a stored result: ${output.result.slice(0, 300)}`,
    ])
    checks.push([
      jobId !== undefined &&
        list.result.includes('| Target | Job | Status |') &&
        list.result.includes(`| node:${NODES.a.alias} | ${jobId} | running |`),
      `job_ls returns a Markdown row for the running job: ${list.result.slice(0, 400)}`,
    ])
    checks.push([
      list.result.includes('bg demo') && list.result.includes(`node:${NODES.a.alias}`),
      `job_ls renders the background description and its target: ${list.result.slice(0, 400)}`,
    ])
    checks.push([
      jobId !== undefined && kill.result.startsWith(`cancellation requested for ${jobId}`),
      `job_kill reports the request it made for a running job: ${kill.result}`,
    ])
    const after = listAfter.result
    checks.push([
      jobId !== undefined &&
        after.includes(`| ${jobId} |`) &&
        !after.includes(`| ${jobId} | running |`),
      `job no longer running after kill: ${after.slice(0, 400)}`,
    ])
    return checks
  },
}
