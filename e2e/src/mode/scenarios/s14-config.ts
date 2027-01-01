import fs from 'node:fs'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { readNdjson } from '../../harness/events.ts'
import { configOf } from '../../harness/profile.ts'
import { waitLog } from '../../harness/wait.ts'
import { NODES, ROOT_A, ROOT_B } from '../config.ts'

import type { ProviderEntry } from '../../harness/events.ts'
import type { Scenario } from '../scenario.ts'

const id = 's14-config'
const task = 'Read the project greeting and report it.'
const node = `node:${NODES.a.alias}`
const target = 'ws:proj'
const requests = (dir: string) => path.join(dir, `${id}-requests.ndjson`)

function parseRequestBody(
  file: string,
): readonly { readonly role: unknown; readonly content: unknown }[] {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!object(value)) return []
  const messages = value['messages']
  if (!Array.isArray(messages)) return []
  return messages.filter(object).map((message) => ({
    role: message['role'],
    content: message['content'],
  }))
}

function addedOnce(body: string, name: string): boolean {
  return body.split(`added: ${name}`).length === 2
}

// Only user messages count. A status read, an assistant tool call or a fixture
// mentioned in a tool result must not masquerade as a delivered notice.
function inbox(dir: string, delegated: boolean): string {
  const last = readNdjson<ProviderEntry>(requests(dir)).findLast(
    (row) => row.delegated === delegated,
  )
  if (!last) throw new Error(`missing ${delegated ? 'child' : 'parent'} request`)
  const messages = parseRequestBody(path.join(dir, `${id}-request-${String(last.index)}.json`))
  return messages
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)))
    .join('\n')
}

function replace(file: string, data: string): void {
  fs.writeFileSync(`${file}.new`, data)
  fs.renameSync(`${file}.new`, file)
}

export const s14Config: Scenario = {
  id,
  task: 'Delegate the greeting check for one project.',
  nodes: ['a', 'b'],
  steps: [
    { tool: 'ws_open', args: { target: `node:${NODES.b.alias}`, path: ROOT_B, name: 'other' } },
    { tool: 'ws_open', args: { target: node, path: ROOT_A, name: 'proj' } },
    {
      tool: 'subagent',
      args: {
        description: 'Check one greeting',
        prompt: task,
        default_target: target,
        permissions: { allow: [target] },
      },
    },
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 10000 } },
    { tool: 'ws_stat', delay_ms: 1000, args: { target } },
    { tool: 'mcp_ls', args: { target: node } },
    { tool: 'lsp_stat', args: { target, timeout_ms: 10000 } },
    { text: 'Greeting checked.' },
  ],
  child: {
    task,
    steps: [
      // Keep the child active across the node's one-second coalescing window.
      { tool: 'read', args: { path: 'hello.txt' }, delay_ms: 1800 },
      { text: 'Greeting read.' },
    ],
  },
  async during({ logDir }) {
    await waitLog(requests(logDir), '"delegated":true', 'first child request', 10000)
    const file = configOf(NODES.a)
    const original = fs.readFileSync(file, 'utf8')
    const command = 'must-not-be-shown-or-started'
    replace(file, `${original}\n[mcp.servers.private_node]\ncommand = "${command}"\n`)
    replace(
      path.join(ROOT_B, '.mcp.json'),
      JSON.stringify({ mcpServers: { private_ws: { command } } }),
    )
    const catalog = path.join(ROOT_A, '.mcp.json')
    const current: unknown = JSON.parse(fs.readFileSync(catalog, 'utf8'))
    if (!object(current)) throw new Error(`invalid workspace MCP catalog: ${catalog}`)
    const servers = current['mcpServers']
    if (!object(servers)) throw new Error(`missing mcpServers in workspace catalog: ${catalog}`)
    servers['shared_service'] = { command }
    replace(catalog, JSON.stringify(current))
    fs.unlinkSync(path.join(ROOT_A, '.lsp.json'))
    return { original }
  },
  check({ logDir, rows, during }) {
    if (typeof during?.original === 'string') fs.writeFileSync(configOf(NODES.a), during.original)
    const parent = inbox(logDir, false)
    const child = inbox(logDir, true)
    const result = (tool: string) => rows.find((row) => row.tool === tool)?.result ?? ''
    return [
      [
        addedOnce(parent, 'private_node') &&
          addedOnce(parent, 'private_ws') &&
          addedOnce(parent, 'shared_service'),
        'root receives each change once, including the other workspace and node',
      ],
      [
        addedOnce(child, 'shared_service') &&
          child.includes('[config changed] target=ws:proj') &&
          child.includes('lsp removed: e2e'),
        'workspace child discovers MCP and LSP changes without a prompt or status call',
      ],
      [
        !child.includes('private_node') && !child.includes('private_ws'),
        'other workspace and node changes do not reach the child',
      ],
      [
        !(parent + child).includes('must-not-be-shown-or-started'),
        'neither inbox contains configuration values',
      ],
      [
        result('ws_stat').includes('mcp added: shared_service') &&
          result('lsp_stat').includes('lsp removed: e2e') &&
          result('mcp_ls').includes('mcp added: private_node'),
        'pending changes are still visible in the respective status views',
      ],
    ]
  },
}
