import fs from 'node:fs'
import path from 'node:path'

import { isResultPath, parseResultReadHint } from '../../harness/result-hints.ts'
import { providerToolText } from '../../harness/surface.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

const NODE_A = `node:${NODES.a.alias}`
const NODE_B = `node:${NODES.b.alias}`
const CLUSTERS = '\u754ce\u0301\u{1f469}\u200d\u{1f4bb}'
const FIRST_PAGE = ['folded:1-3']
const NEXT_PAGE = ['folded:4-5']

export const s7ShellJob: Scenario = {
  id: 's7-shell-job',
  task: 'shell and jobs',
  nodes: ['a', 'b'],
  steps: [
    { tool: 'set_default_target', args: { target: NODE_A } },
    {
      tool: 'shell',
      args: { workdir: ROOT_A, command: "printf 'fg-ok\\n'", shell: 'bash', timeout_ms: 30000 },
    },
    {
      tool: 'shell',
      args: {
        workdir: ROOT_A,
        command: 'for i in 1 2 3; do echo bg-$i; sleep 0.2; done; sleep 30',
        description: `bg demo ${CLUSTERS.repeat(86)}`,
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
    {
      delay_ms: 1200,
      tool: 'read',
      args: { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
    },
    { tool: 'job_ls', args: { targets: [NODE_A], selector: FIRST_PAGE } },
    { tool: 'job_ls', args: { targets: [NODE_A, NODE_B], selector: FIRST_PAGE } },
    { tool: 'job_ls', args: { targets: [NODE_A], selector: NEXT_PAGE } },
    { tool: 'job_ls', args: { targets: [NODE_A, NODE_B], selector: NEXT_PAGE } },
    { tool: 'job_kill', args: { id: '$JOB_ID' } },
    { delay_ms: 300, tool: 'job_ls', args: {} },
    {
      tool: 'shell',
      args: {
        target: NODE_A,
        workdir: ROOT_A,
        command:
          'echo run >> spill-count; for ((i=1;i<=3200;i++)); do printf "row-%04d-abcdefghij\\n" "$i"; done; exit 17',
        shell: 'bash',
        timeout_ms: 30000,
      },
    },
    { tool: 'set_default_target', args: { target: NODE_B } },
    { tool: 'get_default_target', args: {} },
    {
      tool: 'read',
      args: { target: 'result', path: '$RESULT_PATH', selector: ['1-2'] },
    },
    { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-2'] } },
    { text: 'shell complete' },
  ],
  check({ rows, logDir }) {
    const [, foreground, background, output, list, merged, nativeNext, next, kill, listAfter] = rows
    const checks: Check[] = []
    checks.push([
      foreground.result.includes('[exit 0]') && foreground.result.includes('fg-ok'),
      `foreground shell: ${foreground.result}`,
    ])
    const inputOf = (row: (typeof rows)[number]) => {
      const input = row.input
      return typeof input === 'object' && input !== null && !Array.isArray(input)
        ? input
        : undefined
    }
    const selectorOf = (row: (typeof rows)[number]) => {
      const input = inputOf(row)
      return input !== undefined && 'selector' in input ? input.selector : undefined
    }
    const jobId = /started (\S+)/u.exec(background.result)?.[1]
    const jobHint = parseResultReadHint(background.result)
    checks.push([
      jobId !== undefined &&
        !jobId.includes(':') &&
        jobHint !== undefined &&
        jobHint.target === 'result' &&
        isResultPath(jobHint.path) &&
        jobHint.path !== jobId &&
        jobHint.selector.length === 1 &&
        jobHint.selector[0] === '-200' &&
        background.result.includes(`read with read { target: "result", path: "${jobHint.path}"`),
      `background start returns a job id plus the result path hint: ${background.result}`,
    ])
    const outputInput = inputOf(output)
    checks.push([
      output.tool === 'read' &&
        outputInput !== undefined &&
        'target' in outputInput &&
        outputInput.target === 'result' &&
        'path' in outputInput &&
        outputInput.path === jobHint?.path &&
        output.result.includes('bg-1') &&
        output.result.includes('bg-2'),
      `a job's output is a stored result read by the hinted path: ${output.result.slice(0, 300)}`,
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
    const [body, continuation] = list.result.split('\nnext: ')
    const nextSelector = JSON.stringify(NEXT_PAGE)
    checks.push([
      continuation ===
        `job_ls { targets: ${JSON.stringify([NODE_A])}, selector: ${nextSelector} }` &&
        merged.result ===
          `${body}\nnext: job_ls { targets: ${JSON.stringify([NODE_A, NODE_B])}, selector: ${nextSelector} }`,
      'native and WASM spell the same paged job table and next selector',
    ])
    const [firstFold, lastFold, extra] = next.result.split('\n')
    checks.push([
      nativeNext.result === next.result &&
        firstFold.startsWith('\u21b3') &&
        firstFold.endsWith(CLUSTERS.repeat(80)) &&
        lastFold?.startsWith(`\u21b3${CLUSTERS.repeat(6)}`) &&
        extra === undefined &&
        !next.result.includes('\nnext:'),
      'native and WASM return the same two 240-grapheme continuations and reach EOF',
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
    const [spill, setB, getB, first, last] = rows.slice(-5)
    const switched =
      setB.result.includes(`default target: ${NODE_B}`) &&
      getB.result.includes(`default target: ${NODE_B}`)
    checks.push([
      switched,
      `default switch to node B before continuation: ${setB.result}; ${getB.result}`,
    ])
    const shown = providerToolText(logDir, 's7-shell-job', spill.callId)
    const storedHint = parseResultReadHint(shown)
    checks.push([
      switched &&
        spill.result.includes('[exit 17]') &&
        storedHint !== undefined &&
        isResultPath(storedHint.path) &&
        storedHint.path !== jobId &&
        storedHint.selector.length === 1 &&
        storedHint.selector[0] === '-200' &&
        shown.includes(`read with read { target: "result", path: "${storedHint.path}"`) &&
        [first, last].every(({ input }) => {
          const record =
            typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {}
          return (
            'target' in record &&
            record.target === 'result' &&
            'path' in record &&
            record.path === storedHint.path
          )
        }) &&
        JSON.stringify(selectorOf(first)) === JSON.stringify(['1-2']) &&
        JSON.stringify(selectorOf(last)) === JSON.stringify(['-2']) &&
        first.result.includes('row-0001-abcdefghij') &&
        !first.result.includes('row-3200-') &&
        last.result.includes('row-3200-abcdefghij') &&
        !last.result.includes('row-0001-') &&
        fs.readFileSync(path.join(ROOT_A, 'spill-count'), 'utf8') === 'run\n',
      'nonzero exit and overflow coexist; both pages use target result and the hinted path after a default switch, one command execution',
    ])
    return checks
  },
}
