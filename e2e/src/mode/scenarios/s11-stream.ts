import { isResultPath } from '../../harness/result-hints.ts'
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
        timeout_ms: 30000,
      },
    },
    { tool: 'set_default_target', args: {} },
    { tool: 'get_default_target', args: {} },
    { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-4'] } },
    { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['1-3'] } },
    { tool: 'get_default_target', args: {} },
    { text: 'stream complete' },
  ],
  check({ rows }) {
    const [, shell, clear, cleared, tailPage, headPage, stillCleared] = rows
    const checks: Check[] = []
    const inputOf = (row: (typeof rows)[number]) => {
      const input = row.input
      return typeof input === 'object' && input !== null && !Array.isArray(input)
        ? input
        : undefined
    }
    const tailInput = inputOf(tailPage)
    const headInput = inputOf(headPage)
    checks.push([
      clear.result.includes('default target cleared') &&
        cleared.result.includes('default target not set'),
      `the default is cleared before reading stored results: ${clear.result}; ${cleared.result}`,
    ])
    checks.push([
      tailPage.tool === 'read' &&
        headPage.tool === 'read' &&
        tailInput !== undefined &&
        headInput !== undefined &&
        'target' in tailInput &&
        tailInput.target === 'result' &&
        'path' in tailInput &&
        isResultPath(tailInput.path) &&
        'target' in headInput &&
        headInput.target === 'result' &&
        'path' in headInput &&
        headInput.path === tailInput.path,
      `both result pages use read with target result and the same path, without a current default`,
    ])
    checks.push([
      stillCleared.result.includes('default target not set'),
      `result reads do not change the default target: ${stillCleared.result}`,
    ])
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
