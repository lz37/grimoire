import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s11Stream: Scenario = {
  id: 's11-stream',
  task: 'stored stream result',
  nodes: ['a'],
  steps: [
    { tool: 'set_default_target', args: { target: `node:${NODES.a.alias}` } },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: "seq 1 20000; head -c 600 /dev/zero | tr '\\0' x; printf '\\n'",
        shell: 'bash',
        timeout: 30000,
      },
    },
    { tool: 'result_read', args: { id: '$JOB_ID', selector: ['-4'] } },
    { tool: 'result_read', args: { id: '$JOB_ID', selector: ['1-3'] } },
    { text: 'stream complete' },
  ],
  check({ rows }) {
    const [, shell, tailPage, headPage] = rows
    const checks: Check[] = []
    // The harness log truncates a long tool result, so the assertions read the
    // stored page: the shell answer itself only proves the run completed.
    checks.push([
      shell.status === 'completed' && shell.result.startsWith('[exit 0]'),
      `the foreground run completed: ${shell.result.slice(0, 120)}`,
    ])
    checks.push([
      tailPage.status === 'completed' && tailPage.result.includes('20000:'),
      `the last lines are readable from the stored result: ${tailPage.result.slice(0, 200)}`,
    ])
    checks.push([
      tailPage.result.includes('↳'),
      `the folded long line reads back with a continuation marker: ${tailPage.result.slice(-400)}`,
    ])
    checks.push([
      headPage.result.includes('1:') && headPage.result.includes('2:'),
      `a head page is numbered independently of the tail: ${headPage.result.slice(0, 200)}`,
    ])
    return checks
  },
}
