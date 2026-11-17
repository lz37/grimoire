import fs from 'node:fs'
import path from 'node:path'

import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

interface TraceEntry {
  readonly message?: {
    readonly params?: {
      readonly position?: { readonly line?: unknown; readonly character?: unknown }
    }
  }
}

export const s6Lsp: Scenario = {
  id: 's6-lsp',
  task: 'lsp navigation',
  nodes: ['a'],
  steps: [
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
    { tool: 'lsp', args: { action: 'list' } },
    { tool: 'lsp', args: { action: 'diagnostics', path: 'src/sample.rs' } },
    { tool: 'lsp', args: { action: 'definition', path: 'src/sample.rs', line: 1, column: 5 } },
    { tool: 'lsp', args: { action: 'references', path: 'src/sample.rs', line: 1, column: 5 } },
    { tool: 'lsp', args: { action: 'hover', path: 'src/sample.rs', line: 1, column: 5 } },
    { text: 'lsp complete' },
  ],
  check({ rows, traceDir }) {
    const [open, , list, diagnostics, definition, references, hover] = rows
    const checks: Check[] = []
    checks.push([
      open.result.includes('lsp [e2e]'),
      `workspace open reports the configured language server: ${open.result.slice(0, 300)}`,
    ])
    checks.push([list.result.includes('e2e'), `lsp list names the server: ${list.result}`])
    checks.push([
      diagnostics.result.includes('2: 未知标识符 café'),
      `diagnostics carry UTF-8 text and a 1-based line: ${diagnostics.result}`,
    ])
    checks.push([
      ['warning 警告', 'information 信息', 'hint 提示'].every((message) =>
        diagnostics.result.includes(message),
      ),
      `diagnostics preserve warning, information, and hint severities: ${diagnostics.result}`,
    ])
    checks.push([
      definition.result.includes('src/lib.rs:1:5'),
      `definition converts the answer back to character columns: ${definition.result}`,
    ])
    checks.push([
      references.result.includes('src/lib.rs:1:5'),
      `references answers the same location: ${references.result}`,
    ])
    checks.push([
      hover.result.includes('hover 你好 😀'),
      `hover carries the server's payload: ${hover.result.slice(0, 300)}`,
    ])

    const traceFile = path.join(traceDir, 'lsp-trace.ndjson')
    const trace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : ''
    const requests = trace
      .split('\n')
      .filter((line) => line.includes('textDocument/definition'))
      .map((line) => JSON.parse(line) as TraceEntry)
    const position = requests.at(0)?.message?.params?.position
    checks.push([
      position?.line === 0 && position?.character === 5,
      `wire position is UTF-16 (model asked line 1 column 5 → LSP line 0 character 5): ${JSON.stringify(position)}`,
    ])
    const open1 = trace.split('\n').find((line) => line.includes('textDocument/didOpen'))
    checks.push([
      open1 !== undefined && open1.includes('😀漢'),
      'node-side: the server received the document text',
    ])
    return checks
  },
}
