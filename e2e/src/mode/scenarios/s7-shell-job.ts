import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s7ShellJob: Scenario = {
  id: 's7-shell-job',
  task: 'shell and jobs',
  nodes: ['a'],
  steps: [
    { tool: 'anchor', args: { node: NODES.a.alias } },
    { tool: 'shell', args: { workdir: ROOT_A, command: "printf 'fg-ok\\n'", shell: 'bash' } },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: 'for i in 1 2 3; do echo bg-$i; sleep 0.2; done; sleep 30',
        run_in_background: true,
      },
    },
    { delay_ms: 1200, tool: 'result', args: { id: '$JOB_ID', selector: ['-200'] } },
    { tool: 'job', args: { action: 'list' } },
    { tool: 'job', args: { action: 'kill', id: '$JOB_ID' } },
    { delay_ms: 300, tool: 'job', args: { action: 'list' } },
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
      jobId !== undefined && !jobId.includes(':') && background.result.includes('result { node:'),
      `background start returns a bare result id plus how to read it: ${background.result}`,
    ])
    checks.push([
      output.result.includes('bg-1') && output.result.includes('bg-2'),
      `a job's output is a stored result: ${output.result.slice(0, 300)}`,
    ])
    checks.push([
      jobId !== undefined && list.result.includes(`${jobId} (running)`),
      `job list names the job by the same handle: ${list.result.slice(0, 400)}`,
    ])
    checks.push([
      jobId !== undefined && kill.result.startsWith(`killed ${jobId}`),
      `job kill accepts the handle: ${kill.result}`,
    ])
    const after = listAfter.result
    checks.push([
      !after.includes('(running)'),
      `job no longer running after kill: ${after.slice(0, 400)}`,
    ])
    return checks
  },
}
