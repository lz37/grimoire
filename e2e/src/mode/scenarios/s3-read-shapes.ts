import fs from 'node:fs'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { NODES, ROOT_A } from '../config.ts'
import { EDGE_LINES, LONG_LINE, MANY_LINES } from '../fixtures.ts'

import type { Check, Scenario } from '../scenario.ts'

const id = 's3-read-shapes'

export const s3ReadShapes: Scenario = {
  id,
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
    { tool: 'read', args: { path: 'edges.txt' } },
    { tool: 'read', args: { path: 'edges.txt', selector: ['folded:3-3'] } },
    { tool: 'read', args: { path: 'edges.txt', selector: ['folded:4-4'] } },
    { tool: 'read', args: { path: 'edges.txt', selector: ['1-3', 'raw'] } },
    { tool: 'read', args: { path: 'many.txt' } },
    { tool: 'read', args: { path: 'many.txt', selector: ['folded:2001-2005'] } },
    { tool: 'read', args: { path: 'many.txt', selector: ['9999-10000'] } },
    { text: 'read shapes complete' },
  ],
  check({ rows, logDir }) {
    const [
      ,
      ,
      dirRead,
      full,
      window,
      disjoint,
      raw,
      srcDir,
      edges,
      edgesFold,
      edgesTail,
      edgesRaw,
      manyFirst,
      manyTail,
      pastEnd,
    ] = rows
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
    const longHead = LONG_LINE.slice(0, 240)
    const longTail = LONG_LINE.slice(240)
    checks.push([
      edges.result === `1:${EDGE_LINES[0]}\n2:${EDGE_LINES[1]}\n3:${longHead}\n\u21b3${longTail}` &&
        !edges.result.includes('\r') &&
        !edges.result.includes('\nnext:'),
      `CRLF strips its CR, a literal marker survives and a >240 line folds: ${JSON.stringify(edges.result)}`,
    ])
    checks.push([
      edgesFold.result ===
        `3:${longHead}\nnext: read { target: "ws:root", path: "edges.txt", selector: ["folded:4-4"] }`,
      `a folded page inside one logical line carries its continuation: ${JSON.stringify(edgesFold.result)}`,
    ])
    checks.push([
      edgesTail.result === `\u21b3${longTail}`,
      `the folded continuation starts with the marker and has no number: ${JSON.stringify(edgesTail.result)}`,
    ])
    checks.push([
      edgesRaw.result === `${EDGE_LINES[0]}\n${EDGE_LINES[1]}\n${longHead}\n\u21b3${longTail}`,
      `raw drops numbers but keeps folding, stripped CRs and the literal marker: ${JSON.stringify(edgesRaw.result)}`,
    ])
    // dsh's JSON event log caps a tool result string at 8192 characters, so
    // the full page is checked where the model actually received it.
    const fullMany = fs
      .readdirSync(logDir)
      .filter((name) => name.startsWith(`${id}-request-`) && name.endsWith('.json'))
      .flatMap((name) => {
        const request: unknown = JSON.parse(fs.readFileSync(path.join(logDir, name), 'utf8'))
        const messages = object(request) ? request['messages'] : undefined
        return (Array.isArray(messages) ? messages : []).map((message: unknown) => {
          const content = object(message) ? message['content'] : undefined
          return typeof content === 'string' ? content : JSON.stringify(content ?? '')
        })
      })
      .find(
        (text) =>
          text.includes(`2000:${MANY_LINES[1999]}`) &&
          text.includes('next: read { target: "ws:root", path: "many.txt"'),
      )
    const fullLines = fullMany?.split('\n') ?? []
    checks.push([
      fullLines.length === 2001 &&
        fullLines[0] === `1:${MANY_LINES[0]}` &&
        fullLines[1999] === `2000:${MANY_LINES[1999]}` &&
        fullLines[2000] ===
          'next: read { target: "ws:root", path: "many.txt", selector: ["folded:2001-2005"] }',
      `the full model page stops at 2000 folded lines: ${fullLines.length} lines, tail ${JSON.stringify(fullLines.at(-1))}`,
    ])
    checks.push([
      manyFirst.result.startsWith('1:row-0001\n') && manyFirst.result.length === 8192,
      `the event record retains only the display prefix of a >8 KiB page: ${manyFirst.result.length}`,
    ])
    checks.push([
      manyTail.result ===
        MANY_LINES.slice(2000)
          .map((line, index) => `${2001 + index}:${line}`)
          .join('\n'),
      `the continuation reaches the final unterminated-by-page line: ${JSON.stringify(manyTail.result)}`,
    ])
    checks.push([
      pastEnd.status === 'completed' && pastEnd.result === '',
      `a selector past EOF is an empty completed page with no continuation: ${pastEnd.status} ${JSON.stringify(pastEnd.result)}`,
    ])
    return checks
  },
}
