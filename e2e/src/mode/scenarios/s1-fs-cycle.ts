import fs from 'node:fs'
import path from 'node:path'

import { readNdjson } from '../../harness/events.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { ProviderEntry } from '../../harness/events.ts'
import type { Check, Scenario } from '../scenario.ts'

/** The tool names a request body declares, tolerating either wire shape. */
const namesOf = (body: Record<string, unknown>): string[] => {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools.map((tool: unknown) => {
    if (typeof tool !== 'object' || tool === null) return ''
    const entry = tool as {
      readonly function?: { readonly name?: unknown }
      readonly name?: unknown
    }
    const name = entry.function?.name ?? entry.name
    return typeof name === 'string' ? name : ''
  })
}

const GROUPED = ['node', 'workspace', 'anchor', 'global', 'result', 'mcp', 'lsp', 'job']

const FLAT = [
  'node_ls',
  'node_info',
  'ws_open',
  'ws_ls',
  'ws_stat',
  'ws_close',
  'set_default_target',
  'read',
  'write',
  'edit',
  'delete',
  'glob',
  'grep',
  'shell',
  'result_ls',
  'result_read',
  'job_ls',
  'job_kill',
  'wait',
  'subagent',
  'lsp_ls',
  'lsp_stat',
  'lsp_capabilities',
  'lsp_diagnostics',
  'lsp_definition',
  'lsp_implementation',
  'lsp_type_definition',
  'lsp_references',
  'lsp_hover',
  'lsp_symbols',
  'lsp_code_actions',
  'lsp_rename',
  'lsp_rename_file',
  'lsp_request',
  'lsp_reload',
  'mcp_ls',
  'mcp_res_ls',
  'mcp_res',
  'mcp_tool_describe',
  'mcp_tool_call',
  'mcp_reload',
]

export const s1FsCycle: Scenario = {
  id: 's1-fs-cycle',
  task: 'file cycle',
  nodes: ['a'],
  steps: [
    { tool: 'node_ls', args: {} },
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'ws_stat', args: { selector: ['folded:1-3'] } },
    { tool: 'ws_stat', args: { selector: ['folded:4-6'] } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'write', args: { path: 'cycle.rs', content: 'alpha\n' } },
    { tool: 'edit', args: { path: 'cycle.rs', old_string: 'alpha', new_string: 'beta' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    { tool: 'glob', args: { path: '.', pattern: '*.rs' } },
    { tool: 'grep', args: { path: '.', pattern: 'beta' } },
    // A search under a subdirectory answers every path relative to the workspace
    // root, so the row copies straight back into `read`.
    { tool: 'glob', args: { path: 'src', pattern: '*.rs' } },
    { tool: 'read', args: { path: 'src/lib.rs' } },
    { tool: 'grep', args: { path: 'src', pattern: 'fn ' } },
    { tool: 'delete', args: { path: 'cycle.rs' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    // The same copy-back on a node target: no workspace, so the row and the
    // argument it round-trips into are the target's own absolute spelling.
    {
      tool: 'glob',
      args: { target: `node:${NODES.a.alias}`, path: ROOT_A, pattern: '*.rs' },
    },
    {
      tool: 'read',
      args: { target: `node:${NODES.a.alias}`, path: path.join(ROOT_A, 'src/lib.rs') },
    },
    { text: 'fs cycle complete' },
  ],
  check({ rows, logDir }) {
    const [
      list,
      open,
      set,
      stat,
      statNext,
      read1,
      write,
      edit,
      read2,
      glob,
      grep,
      globScoped,
      readScoped,
      grepScoped,
      del,
      read3,
      nodeGlob,
      nodeRead,
    ] = rows
    const checks: Check[] = []
    const providerLog = path.join(logDir, 's1-fs-cycle-requests.ndjson')
    const requests = readNdjson<ProviderEntry>(providerLog)
    const first = requests.find((entry) => entry.kind === 'tool')
    let names: string[] = []
    if (first !== undefined) {
      const bodyPath = path.join(logDir, `s1-fs-cycle-request-${String(first.index)}.json`)
      if (fs.existsSync(bodyPath)) {
        const body = JSON.parse(fs.readFileSync(bodyPath, 'utf8')) as Record<string, unknown>
        names = namesOf(body)
      }
    }
    checks.push([
      FLAT.length === 41 &&
        FLAT.every((name) => names.filter((entry) => entry === name).length === 1),
      `every flat contract tool is mounted exactly once: ${names.length} names advertised`,
    ])
    checks.push([
      GROUPED.every((name) => !names.includes(name)),
      `the grouped tool families are gone: ${names.join(', ')}`,
    ])
    checks.push([
      ['run_code', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'].every(
        (name) => !names.includes(name),
      ),
      'standalone Grimoire keeps flat tools and hides host schedules under deployment PTC',
    ])
    checks.push([
      list.tool === 'node_ls' && list.result.includes(`| ${NODES.a.alias} | online |`),
      `node list sees ${NODES.a.alias} online: ${list.result.slice(0, 200)}`,
    ])
    checks.push([
      open.result.includes(`node=${NODES.a.alias} workspace=root`) && open.result.includes(ROOT_A),
      `ws_open returns the alias and its real path: ${open.result.slice(0, 200)}`,
    ])
    checks.push([
      set.result.includes('default target: ws:root'),
      `set_default_target pins the workspace: ${set.result}`,
    ])
    checks.push([
      stat.result.startsWith('1:| Workspace | Root | Status |') &&
        stat.result.includes(`| root | ${ROOT_A} |`) &&
        stat.result.includes('next: ws_stat { target: "ws:root", selector: ["folded:4-6"] }') &&
        !stat.result.includes('| Kind | Server | Status |'),
      `ws_stat pages the native Markdown observation: ${stat.result}`,
    ])
    checks.push([
      statNext.result.includes('| Kind | Server | Status |') &&
        !statNext.result.includes('| Workspace | Root | Status |'),
      `ws_stat continuation stays in the same document: ${statNext.result}`,
    ])
    checks.push([read1.result.includes('hello from node a'), `read hello.txt: ${read1.result}`])
    checks.push([
      write.result.startsWith('wrote cycle.rs\n\nLSP DIAGNOSTICS'),
      `write names the workspace-relative path, advisory separated: ${write.result.slice(0, 300)}`,
    ])
    checks.push([
      edit.result.startsWith('edited cycle.rs (1 replacements)\n\nLSP DIAGNOSTICS'),
      `edit names the workspace-relative path, advisory separated: ${edit.result.slice(0, 300)}`,
    ])
    const diagnosticMessages = ['未知标识符 café', 'warning 警告', 'information 信息', 'hint 提示']
    for (const [name, outcome] of [
      ['write', write],
      ['edit', edit],
    ] as const) {
      checks.push([
        diagnosticMessages.every((message) => outcome.result.includes(message)),
        `${name} carries all four same-version diagnostic severities: ${outcome.result}`,
      ])
    }
    checks.push([
      diagnosticMessages.every((message) => !del.result.includes(message)),
      `delete never emits file diagnostics: ${del.result}`,
    ])
    checks.push([read2.result.includes('1:beta'), `read after edit: ${read2.result}`])
    checks.push([
      /^\d+:\| cycle\.rs \| file \|$/mu.test(glob.result) &&
        /^\d+:\| src\/lib\.rs \| file \|$/mu.test(glob.result),
      `glob names the written file and the fixture as path rows: ${glob.result.slice(0, 300)}`,
    ])
    checks.push([
      /^\d+:    cycle\.rs:1: beta$/mu.test(grep.result),
      `grep finds the edited line in a code block: ${grep.result.slice(0, 300)}`,
    ])
    checks.push([
      globScoped.result ===
        '1:| Path | Kind |\n2:| --- | --- |\n3:| src/lib.rs | file |\n4:| src/sample.rs | file |',
      `a search under src answers workspace-root-relative paths: ${globScoped.result.slice(0, 300)}`,
    ])
    checks.push([
      readScoped.result === '1:// 😀x',
      `the glob row copies back into read verbatim: ${readScoped.result.slice(0, 200)}`,
    ])
    checks.push([
      grepScoped.result === '1:    src/sample.rs:2: fn main() {}',
      `grep under src names the same root-relative path: ${grepScoped.result.slice(0, 300)}`,
    ])
    checks.push([
      del.result.startsWith('deleted 1 entries under cycle.rs'),
      `delete names the workspace-relative path: ${del.result}`,
    ])
    checks.push([
      /path_invalid|not_found/u.test(read3.result),
      `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
    ])
    checks.push([
      nodeGlob.result ===
        `1:| Path | Kind |\n2:| --- | --- |\n3:| ${path.join(ROOT_A, 'src/lib.rs')} | file |\n4:| ${path.join(ROOT_A, 'src/sample.rs')} | file |`,
      `a node glob answers the target's absolute spelling: ${nodeGlob.result.slice(0, 400)}`,
    ])
    checks.push([
      nodeRead.result === '1:// 😀x',
      `the absolute row copies back into read on the node target: ${nodeRead.result.slice(0, 200)}`,
    ])
    checks.push([
      !fs.existsSync(path.join(ROOT_A, 'cycle.rs')),
      'node-side: cycle.rs is gone from disk',
    ])
    return checks
  },
}
