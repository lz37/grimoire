import fs from 'node:fs'
import path from 'node:path'

import { readNdjson } from '../../harness/events.ts'
import { isResultPath, parseResultReadHint } from '../../harness/result-hints.ts'
import { providerToolText } from '../../harness/surface.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

interface TraceEntry {
  readonly message?: {
    readonly method?: unknown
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
    { tool: 'lsp_ls', args: { timeout_ms: 30000 } },
    { tool: 'lsp_diagnostics', args: { path: 'src/sample.rs', timeout_ms: 30000 } },
    {
      tool: 'lsp_definition',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 },
    },
    {
      tool: 'lsp_references',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 },
    },
    {
      tool: 'lsp_implementation',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 },
    },
    {
      tool: 'lsp_type_definition',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 },
    },
    { tool: 'lsp_symbols', args: { path: 'src/sample.rs', timeout_ms: 30000 } },
    {
      tool: 'lsp_code_actions',
      args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 },
    },
    {
      tool: 'lsp_rename',
      args: {
        path: 'src/sample.rs',
        line: 1,
        column: 5,
        new_name: 'renamed',
        apply: false,
        timeout_ms: 30000,
      },
    },
    {
      tool: 'lsp_rename_file',
      args: { path: 'src/sample.rs', new_name: 'src/moved.rs', apply: false, timeout_ms: 30000 },
    },
    { tool: 'lsp_hover', args: { path: 'src/sample.rs', line: 1, column: 5, timeout_ms: 30000 } },
    { tool: 'lsp_stat', args: { timeout_ms: 30000 } },
    {
      tool: 'lsp_stat',
      args: { target: 'ws:root', selector: ['folded:1-1'], timeout_ms: 30000 },
    },
    {
      tool: 'lsp_stat',
      args: { target: 'ws:root', selector: ['folded:2-2'], timeout_ms: 30000 },
    },
    { tool: 'lsp_capabilities', args: { path: 'src/sample.rs', timeout_ms: 30000 } },
    {
      tool: 'lsp_capabilities',
      args: {
        target: 'ws:root',
        path: 'src/sample.rs',
        selector: ['folded:1-1'],
        timeout_ms: 30000,
      },
    },
    {
      tool: 'lsp_capabilities',
      args: {
        target: 'ws:root',
        path: 'src/sample.rs',
        selector: ['folded:2-2'],
        timeout_ms: 30000,
      },
    },
    {
      tool: 'lsp_request',
      args: {
        query: 'textDocument/hover',
        path: 'src/sample.rs',
        line: 1,
        column: 5,
        timeout_ms: 30000,
      },
    },
    { tool: 'lsp_request', args: { query: 'e2e/large', timeout_ms: 30000 } },
    {
      tool: 'read',
      args: { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
    },
    {
      tool: 'read',
      args: { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
    },
    { tool: 'reload', args: { component: 'lsp', server: 'e2e', timeout_ms: 20000 } },
    { tool: 'lsp_diagnostics', args: { path: 'src/sample.rs', timeout_ms: 30000 } },
    { text: 'lsp complete' },
  ],
  check({ rows, traceDir, logDir }) {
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
      statHead,
      statNext,
      capabilities,
      capabilitiesHead,
      capabilitiesNext,
      request,
      largeRequest,
      firstRead,
      secondRead,
      reload,
      afterReload,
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
      rename.result.includes('rename src/sample.rs -> renamed: preview (not applied)'),
      `lsp_rename previews the workspace edit in the workspace's spelling: ${rename.result.slice(0, 300)}`,
    ])
    checks.push([
      rename.result.includes('edits: src/sample.rs (1 edits)'),
      `the preview's edit list names the same workspace-relative document: ${rename.result.slice(0, 400)}`,
    ])
    checks.push([
      renameFile.result.includes('move src/sample.rs -> src/moved.rs: preview (not moved)'),
      `lsp_rename_file previews the move without touching the file: ${renameFile.result.slice(0, 300)}`,
    ])
    checks.push([
      hover.result.includes('hover 你好 😀'),
      `hover carries the server's payload: ${hover.result.slice(0, 300)}`,
    ])
    const inputOf = (row: (typeof rows)[number]): Record<string, unknown> => {
      const input = row.input
      return typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    }
    const selectorOf = (row: (typeof rows)[number]): readonly unknown[] => {
      const selector = inputOf(row)['selector']
      return Array.isArray(selector) ? selector : []
    }
    checks.push([
      stat.result.includes('| e2e | running | initialized |'),
      `lsp_stat reports lifecycle and initialization: ${stat.result.slice(0, 300)}`,
    ])
    checks.push([
      statHead.result.startsWith('1:') &&
        statHead.result.includes(
          'next: lsp_stat { target: "ws:root", timeout_ms: 30000, selector: ["folded:2-2"] }',
        ),
      `lsp_stat's logical continuation replays target and timeout_ms: ${statHead.result}`,
    ])
    checks.push([
      statNext.status === 'completed' && statNext.result.startsWith('2:'),
      `the copied lsp_stat continuation serves the next document line: ${statNext.result.slice(0, 200)}`,
    ])
    checks.push([
      capabilities.result.includes('## e2e (initialized)') &&
        capabilities.result.includes('"definitionProvider":true'),
      `lsp_capabilities reports what the server advertised: ${capabilities.result.slice(0, 300)}`,
    ])
    checks.push([
      capabilitiesHead.result.startsWith('1:') &&
        capabilitiesHead.result.includes(
          'next: lsp_capabilities { target: "ws:root", path: "src/sample.rs", timeout_ms: 30000, selector: ["folded:2-2"] }',
        ),
      `lsp_capabilities' logical continuation replays target, path, and timeout_ms: ${capabilitiesHead.result}`,
    ])
    checks.push([
      capabilitiesNext.status === 'completed' && capabilitiesNext.result.startsWith('2:'),
      `the copied lsp_capabilities continuation serves the next document line: ${capabilitiesNext.result.slice(0, 200)}`,
    ])
    checks.push([
      request.result.includes('hover 你好 😀'),
      `lsp_request forwards the raw method: ${request.result.slice(0, 300)}`,
    ])
    checks.push([
      largeRequest.status === 'completed' && largeRequest.result.startsWith('1:row-0001'),
      `the large reply's preview is the first default window: ${largeRequest.result.slice(0, 200)}`,
    ])
    const largeId = inputOf(firstRead)['path']
    const largeHint = parseResultReadHint(providerToolText(logDir, 's6-lsp', largeRequest.callId))
    checks.push([
      firstRead.status === 'completed' &&
        secondRead.status === 'completed' &&
        firstRead.tool === 'read' &&
        secondRead.tool === 'read' &&
        inputOf(firstRead)['target'] === 'result' &&
        inputOf(secondRead)['target'] === 'result' &&
        isResultPath(largeId) &&
        largeHint !== undefined &&
        largeId === largeHint.path &&
        largeId === inputOf(secondRead)['path'],
      `both stored pages read the same sealed result path from the hint: ${String(largeId)} / ${String(inputOf(secondRead)['path'])}`,
    ])
    checks.push([
      selectorOf(firstRead).length === 1 &&
        selectorOf(firstRead)[0] === 'folded:2001-4000' &&
        selectorOf(secondRead).length === 1 &&
        selectorOf(secondRead)[0] === 'folded:4001-4100',
      `the emitted selectors are reused verbatim: ${JSON.stringify([selectorOf(firstRead), selectorOf(secondRead)])}`,
    ])
    checks.push([
      firstRead.result.startsWith('2001:row-2001'),
      `the first read starts at the default window's boundary: ${firstRead.result.slice(0, 120)}`,
    ])
    checks.push([
      secondRead.result.startsWith('4001:row-4001') &&
        secondRead.result.includes('4100:row-4100') &&
        !secondRead.result.includes('next: read'),
      `the second read serves the exact tail of the same document: ${secondRead.result.slice(0, 120)} … ${secondRead.result.slice(-120)}`,
    ])
    checks.push([
      reload.status === 'completed' && /^e2e: running\r?$/mu.test(reload.result),
      `reload restarts the LSP server it names: ${reload.result.slice(0, 200)}`,
    ])
    checks.push([
      afterReload.status === 'completed' &&
        afterReload.result.includes('## e2e (4 diagnostics)') &&
        afterReload.result.includes('未知标识符 café'),
      `the restarted LSP server answers diagnostics: ${afterReload.result.slice(0, 200)}`,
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
    const wire = readNdjson<TraceEntry>(traceFile)
    const largeCalls = wire.filter((entry) => entry.message?.method === 'e2e/large')
    checks.push([
      wire.filter((entry) => entry.message?.method === 'initialize').length === 2,
      'node-side: the LSP initialized once before and once after reload',
    ])
    checks.push([
      largeCalls.length === 1,
      `reading both stored pages never replays the raw request: ${largeCalls.length} e2e/large call(s)`,
    ])
    return checks
  },
}
