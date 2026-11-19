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
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'lsp_ls', args: { timeout: 30 } },
    { tool: 'lsp_diagnostics', args: { path: 'src/sample.rs', timeout: 30 } },
    {
      tool: 'lsp_definition',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    {
      tool: 'lsp_references',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    {
      tool: 'lsp_implementation',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    {
      tool: 'lsp_type_definition',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    { tool: 'lsp_symbols', args: { path: 'src/sample.rs', timeout: 30 } },
    {
      tool: 'lsp_code_actions',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    {
      tool: 'lsp_rename',
      args: {
        path: 'src/sample.rs',
        line: 1,
        column: 5,
        new_name: 'renamed',
        apply: false,
        timeout: 30,
      },
    },
    {
      tool: 'lsp_rename_file',
      args: { path: 'src/sample.rs', new_name: 'src/moved.rs', apply: false, timeout: 30 },
    },
    { tool: 'lsp_hover', args: { path: 'src/sample.rs', line: 1, column: 5, timeout: 30 } },
    { tool: 'lsp_stat', args: { timeout: 30 } },
    { tool: 'lsp_capabilities', args: { path: 'src/sample.rs', timeout: 30 } },
    {
      tool: 'lsp_request',
      args: { query: 'textDocument/hover', path: 'src/sample.rs', line: 1, column: 5, timeout: 30 },
    },
    { tool: 'lsp_reload', args: { server: 'e2e', timeout: 20 } },
    { text: 'lsp complete' },
  ],
  check({ rows, traceDir }) {
    const [
      open,
      ,
      list,
      diagnostics,
      definition,
      references,
      implementation,
      typeDefinition,
      symbols,
      codeActions,
      rename,
      renameFile,
      hover,
      stat,
      capabilities,
      request,
      reload,
    ] = rows
    const checks: Check[] = []
    checks.push([
      open.result.includes('lsp [e2e]'),
      `ws_open reports the configured language server: ${open.result.slice(0, 300)}`,
    ])
    checks.push([
      list.result.includes('| Server | Status |') && list.result.includes('| e2e |'),
      `lsp_ls names the server in a Markdown table: ${list.result}`,
    ])
    checks.push([
      diagnostics.result.includes('## e2e (4 diagnostics)') &&
        diagnostics.result.includes('| 2 | 1 | error |') &&
        diagnostics.result.includes('未知标识符 café'),
      `diagnostics carry UTF-8 text and a 1-based line: ${diagnostics.result}`,
    ])
    checks.push([
      ['error', 'warning 警告', 'information 信息', 'hint 提示'].every((message) =>
        diagnostics.result.includes(message),
      ),
      `diagnostics preserve error, warning, information, and hint severities: ${diagnostics.result}`,
    ])
    checks.push([
      definition.result.includes('| src/lib.rs | 1 | 5 |'),
      `definition converts the answer back to character columns: ${definition.result}`,
    ])
    checks.push([
      references.result.includes('| src/lib.rs | 1 | 5 |'),
      `references answers the same location: ${references.result}`,
    ])
    checks.push([
      implementation.result.includes('| src/lib.rs | 1 | 5 |'),
      `implementation answers the same location: ${implementation.result}`,
    ])
    checks.push([
      typeDefinition.result.includes('| src/lib.rs | 1 | 5 |'),
      `type_definition answers the same location: ${typeDefinition.result}`,
    ])
    checks.push([
      symbols.result.includes('| main | 12 |') && symbols.result.includes('| src/sample.rs |'),
      `lsp_symbols renders the document symbol and its location: ${symbols.result.slice(0, 300)}`,
    ])
    checks.push([
      codeActions.result.includes('e2e') && /no actions|0 actions/u.test(codeActions.result),
      `lsp_code_actions reports the empty action set: ${codeActions.result.slice(0, 300)}`,
    ])
    checks.push([
      rename.result.includes(
        `rename ${path.join(ROOT_A, 'src/sample.rs')} -> renamed: preview (not applied)`,
      ),
      `lsp_rename previews the workspace edit: ${rename.result.slice(0, 300)}`,
    ])
    checks.push([
      renameFile.result.includes(
        `move ${path.join(ROOT_A, 'src/sample.rs')} -> ${path.join(ROOT_A, 'src/moved.rs')}: preview (not moved)`,
      ),
      `lsp_rename_file previews the move without touching the file: ${renameFile.result.slice(0, 300)}`,
    ])
    checks.push([
      hover.result.includes('hover 你好 😀'),
      `hover carries the server's payload: ${hover.result.slice(0, 300)}`,
    ])
    checks.push([
      stat.result.includes('e2e (running)') && stat.result.includes('initialized'),
      `lsp_stat reports lifecycle and initialization: ${stat.result.slice(0, 300)}`,
    ])
    checks.push([
      capabilities.result.includes('initialized') &&
        capabilities.result.includes('"definitionProvider":true'),
      `lsp_capabilities reports what the server advertised: ${capabilities.result.slice(0, 300)}`,
    ])
    checks.push([
      request.result.includes('hover 你好 😀'),
      `lsp_request forwards the raw method: ${request.result.slice(0, 300)}`,
    ])
    checks.push([
      reload.status === 'completed' && reload.result.includes('e2e ('),
      `lsp_reload restarts the server it names: ${reload.result.slice(0, 200)}`,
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
