import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s3ReadShapes: Scenario = {
  id: 's3-read-shapes',
  task: 'read shapes',
  nodes: ['a'],
  steps: [
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'read', args: { path: '.' } },
    { tool: 'read', args: { path: 'lines.txt' } },
    { tool: 'read', args: { path: 'lines.txt', selector: ['2-3'] } },
    { tool: 'read', args: { path: 'lines.txt', selector: ['5', '1-2'] } },
    { tool: 'read', args: { path: 'lines.txt', selector: ['2-3', 'raw'] } },
    { tool: 'read', args: { path: 'src' } },
    { text: 'read shapes complete' },
  ],
  check({ rows }) {
    const [, , dirRead, full, window, disjoint, raw, srcDir] = rows
    const checks: Check[] = []
    checks.push([
      /^\d+:\| hello\.txt \| file \| \d+ B \|$/mu.test(dirRead.result) &&
        /^\d+:\| src \| dir \| {2}\|$/mu.test(dirRead.result),
      `read on a directory renders the entry table: ${dirRead.result.slice(0, 300)}`,
    ])
    checks.push([
      full.result === '1:line-1\n2:line-2\n3:line-3\n4:line-4\n5:line-5',
      `full read renders every numbered line: ${JSON.stringify(full.result)}`,
    ])
    checks.push([
      window.result ===
        '2:line-2\n3:line-3\nnext: read { target: "ws:root", path: "lines.txt", selector: ["4-5"] }',
      `selector returns exactly lines 2-3 plus a reusable next page: ${JSON.stringify(window.result)}`,
    ])
    checks.push([
      disjoint.result === '1:line-1\n2:line-2\n5:line-5',
      `two disjoint ranges are one ascending page: ${JSON.stringify(disjoint.result)}`,
    ])
    // The harness records the rendered result, not the structured value, so the
    // field shape is asserted in the arcanist tests; here the proof is that the
    // page is complete and carries no truncation note.
    checks.push([
      !disjoint.result.includes('stopped at its byte budget') &&
        !disjoint.result.includes('next: read'),
      `a complete page carries no continuation note: ${JSON.stringify(disjoint.result.slice(-120))}`,
    ])
    checks.push([
      raw.result ===
        'line-2\nline-3\nnext: read { target: "ws:root", path: "lines.txt", selector: ["4-5","raw"] }',
      `raw suppresses numbers and carries into the next page: ${JSON.stringify(raw.result)}`,
    ])
    checks.push([
      srcDir.result.includes('sample.rs') && srcDir.result.includes('lib.rs'),
      `read on src lists both files: ${srcDir.result.slice(0, 300)}`,
    ])
    return checks
  },
}
