import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { REPO_ROOT } from './context.ts'
import { readNdjson } from './events.ts'
import { messageText } from './scripted.ts'

import type { ProviderEntry } from './events.ts'
import type { RawMessage } from './scripted.ts'

export function lastMessages(dir: string, runId: string, delegated: boolean) {
  const entry = readNdjson<ProviderEntry>(path.join(dir, runId + '-requests.ndjson')).findLast(
    (item) => item.kind !== 'title' && Boolean(item.delegated) === delegated,
  )
  assert(entry, delegated ? 'missing final child request' : 'missing final parent request')
  const file = path.join(dir, `${runId}-request-${String(entry.index)}.json`)
  const body = JSON.parse(fs.readFileSync(file, 'utf8')) as { messages: RawMessage[] }
  return body.messages
}

// A long result has only a prefix in dsh's JSON stream. Check its tail on
// the actual provider request, not the preview or the host spill file.
export function providerToolText(dir: string, runId: string, callId: string) {
  const replies = lastMessages(dir, runId, false).filter(
    (item) => item.role === 'tool' && item.tool_call_id === callId,
  )
  assert.equal(replies.length, 1, 'missing or ambiguous provider reply for ' + callId)
  return messageText(replies[0])
}

// conformance/tools.test.ts enforces one declaration per same-named file.
const names = fs
  .readdirSync(path.join(REPO_ROOT, 'conformance', 'tools'))
  .filter((name) => name.endsWith('.pkl'))
  .map((name) => path.basename(name, '.pkl'))
const catalog = new Set(names)

export function publicTool(tool: string) {
  return catalog.has(tool) ? tool : 'other'
}

// dsh can add orchestration and host tools beside the remote catalog.
const hostTools = new Set([
  'create_goal',
  'get_goal',
  'update_goal',
  'list_agents',
  'send_message',
  'subagent_fork',
  'todo_write',
  'wait_agent',
  'web_fetch',
])
const anchor = 'Tools address one execution target:'
const markers = [
  'read-only resource target',
  'Discover before calling.',
  'target_invalid',
  'target_missing',
  'kind_not_allowed',
  'workspace_unknown',
  'workspace_ambiguous',
  'target_denied',
]
interface Schema {
  readonly type?: string
  readonly properties?: Record<string, Schema>
  readonly required?: string[]
  readonly description?: string
  readonly additionalProperties?: boolean
  readonly items?: Schema
}
interface Tool {
  readonly name: string
  readonly description?: string
  readonly parameters?: Schema
  readonly input_schema?: Schema
}
interface Request {
  readonly system?: unknown
  readonly messages?: readonly { role: string; content: unknown }[]
  readonly tools?: readonly (Tool | { function: Tool })[]
}

function text(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(text).join('\n')
  if (
    typeof content === 'object' &&
    content !== null &&
    'text' in content &&
    typeof content.text === 'string'
  )
    return content.text
  return ''
}

/** Check what the provider received, never the task text or tool descriptions as instructions. */
export function checkRequest(body: Request, mode: 'standard' | 'grimoire' | 'ptc'): void {
  const system = [
    text(body.system),
    ...(body.messages ?? [])
      .filter(({ role }) => role === 'system' || role === 'developer')
      .map(({ content }) => text(content)),
  ].join('\n')
  const remote = mode === 'grimoire'
  if (remote) {
    for (const message of body.messages ?? []) {
      if (message.role !== 'tool') continue
      const output = text(message.content)
      assert.doesNotMatch(
        output,
        /Full formatted result stored at: [^\n]*dsh-spill-/u,
        'Grimoire output directed the model to an inaccessible host spill',
      )
    }
  }
  assert.equal(system.split(anchor).length - 1, remote ? 1 : 0, `${mode}: workflow copies`)
  for (const marker of markers) assert.equal(system.includes(marker), remote, `${mode}: ${marker}`)
  const tools = new Map<string, Tool>()
  for (const entry of body.tools ?? []) {
    const tool = 'function' in entry ? entry.function : entry
    assert(!tools.has(tool.name), `duplicate tool: ${tool.name}`)
    tools.set(tool.name, tool)
  }
  assert(
    !tools.has('result_read') && !tools.has('result_ls'),
    `${mode}: retired result tools must not be exposed`,
  )
  if (!remote) {
    assert(!tools.has('code_mode'), `${mode}: unexpected Grimoire executor`)
    for (const name of names) {
      const tool = tools.get(name)
      if (!tool) continue
      assert(
        ['edit', 'glob', 'grep', 'job_kill', 'read', 'subagent', 'write'].includes(name),
        `unexpected remote ${name}`,
      )
      const fields = (tool.parameters ?? tool.input_schema)?.properties
      assert(
        fields && !('target' in fields || 'permissions' in fields || 'default_target' in fields),
        `remote schema on ${name}`,
      )
    }
    if (mode === 'ptc') {
      assert(tools.has('run_code'), 'PTC executor missing')
      return
    }
  }
  const read = tools.get('read')
  const schema = read?.parameters ?? read?.input_schema
  const field = remote ? 'path' : 'file_path'
  assert(
    schema && schema.required?.includes(field) && schema.properties?.[field],
    `read requires ${field}`,
  )
  assert.equal(schema.properties[remote ? 'file_path' : 'path'], undefined, 'mixed read schemas')
  assert.equal(Object.hasOwn(schema.properties, 'target'), remote, 'wrong read target schema')
  if (!remote) return
  assert.deepEqual(schema.required?.toSorted(), ['path'], 'read requires only path')
  assert(Object.hasOwn(schema.properties, 'selector'), 'read selector schema missing')
  for (const name of names) assert(tools.has(name), `missing catalog tool: ${name}`)
  for (const name of tools.keys()) {
    assert(catalog.has(name) || hostTools.has(name), `unexpected tool: ${name}`)
  }
  assert.equal(names.length, 41, 'Grimoire exposes 41 catalog tools')
  const executor = tools.get('code_mode')
  const executorSchema = executor?.parameters ?? executor?.input_schema
  assert.deepEqual(executorSchema?.required, ['code'], 'code_mode requires only code')
  const executorFields = executorSchema?.properties
  assert.deepEqual(Object.keys(executorFields ?? {}).sort(), ['code', 'reset', 'timeout'])
  assert.equal(executorFields?.code?.type, 'string')
  assert.equal(executorFields?.reset?.type, 'boolean')
  assert.match(executorFields?.timeout?.type ?? '', /^(integer|number)$/u)
  const requiredOf = (name: string): readonly string[] => {
    const tool = tools.get(name)
    return (tool?.parameters ?? tool?.input_schema)?.required ?? []
  }
  for (const name of names) {
    assert(!requiredOf(name).includes('timeout'), `remote ${name} must not require timeout`)
  }
  assert.deepEqual(requiredOf('shell').toSorted(), ['command'], 'shell requires only command')
  assert.match(tools.get('shell')?.description ?? '', /\btoolcall ls\b/u)
  assert.match(system, /\btoolcall ls\b/u)
  assert(system.includes('"$TOOLCALL_BIN"'), 'missing shell command collision guidance')
  assert.deepEqual(requiredOf('glob').toSorted(), ['pattern'], 'glob requires only pattern')
  assert.deepEqual(requiredOf('grep').toSorted(), ['pattern'], 'grep requires only pattern')
  assert.deepEqual(
    requiredOf('mcp_tool_call').toSorted(),
    ['server', 'tool'],
    'mcp_tool_call requires server and tool',
  )
  const getter = tools.get('get_default_target')
  const getterParams = getter?.parameters ?? getter?.input_schema
  assert(getterParams, 'get_default_target schema missing')
  assert.deepEqual(getterParams.properties ?? {}, {}, 'get_default_target takes no arguments')
  assert.deepEqual(getterParams.required ?? [], [], 'get_default_target requires no arguments')
  const child = tools.get('subagent')
  const params = child?.parameters ?? child?.input_schema
  assert.deepEqual(params?.required?.toSorted(), ['description', 'permissions', 'prompt'])
  assert.equal(params?.properties?.default_target?.type, 'string')
  const policy = params?.properties?.permissions
  assert.equal(policy?.additionalProperties, false)
  for (const list of ['allow', 'deny']) {
    const rule = policy?.properties?.[list]
    assert.equal(rule?.type, 'array')
    assert.equal(rule?.items?.type, 'string')
  }
  assert.match(
    policy?.properties?.allow?.description ?? '',
    /omitted allows every target before deny/u,
  )
}

/** Keep counts separate for first and later requests, including the final text turn. */
export function auditProviderSurface(
  logDir: string,
  runId: string,
  standard: boolean,
  expectedParent: number,
  expectedChild: number,
): void {
  const rows = readNdjson<ProviderEntry>(path.join(logDir, `${runId}-requests.ndjson`)).filter(
    ({ kind }) => kind !== 'title',
  )
  const child = rows.filter(({ delegated }) => delegated).length
  const parent = rows.length - child
  assert.equal(parent, expectedParent, `${runId}: missing or extra parent requests`)
  assert.equal(child, expectedChild, `${runId}: missing or extra child requests`)
  assert(parent > 0, 'no parent provider requests')
  const mode = standard ? 'standard' : 'grimoire'
  for (const { index, kind } of rows) {
    assert.notEqual(
      kind,
      'script_error',
      `${runId}: scripted transform failed at request ${String(index)}`,
    )
    const file = path.join(logDir, `${runId}-request-${String(index)}.json`)
    try {
      checkRequest(JSON.parse(fs.readFileSync(file, 'utf8')) as Request, mode)
    } catch (error) {
      throw new Error(`${file}: ${String(error)}`, { cause: error })
    }
  }
  const counts = (total: number) => ({ total, workflow: standard ? 0 : total })
  const conversation = (total: number) => ({ first: counts(1), followup: counts(total - 1) })
  const evidence = {
    mode,
    parent: conversation(parent),
    ...(child === 0 ? {} : { child: conversation(child) }),
  }
  fs.writeFileSync(path.join(logDir, 'surface.json'), `${JSON.stringify(evidence)}\n`)
}
