import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from './arguments.ts'
import { REPO_ROOT } from './context.ts'
import { readNdjson } from './events.ts'
import { messageText } from './scripted.ts'

import type { ProviderEntry } from './events.ts'
import type { RawMessage } from './scripted.ts'

function requestFile(dir: string, runId: string, index: unknown) {
  return path.join(dir, `${runId}-request-${String(index)}.json`)
}

function requests(dir: string, runId: string) {
  return readNdjson<ProviderEntry>(path.join(dir, `${runId}-requests.ndjson`)).filter(
    ({ kind }) => kind !== 'title' && kind !== 'compact',
  )
}

export function providerInputs(dir: string, runId: string) {
  // oxlint-disable-next-line oxc/no-map-spread -- Attach the body without mutating the request-log entry.
  return requests(dir, runId).map((entry) => ({
    ...entry,
    body: readProviderRequest(requestFile(dir, runId, entry.index)),
  }))
}

export function lastMessages(dir: string, runId: string, delegated: boolean) {
  const entry = requests(dir, runId).findLast((item) => Boolean(item.delegated) === delegated)
  assert(entry, delegated ? 'missing final child request' : 'missing final parent request')
  return readProviderRequest(requestFile(dir, runId, entry.index)).messages ?? []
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
const memoryWrites = ['retain', 'memory_edit', 'forget', 'memory_delete'] as const
const memoryTools = new Set<string>(['recall', ...memoryWrites])

export function publicTool(tool: string) {
  return catalog.has(tool) ? tool : 'other'
}

// dsh can add orchestration and host tools beside the remote catalog.
const hostTools = new Set([
  'create_goal',
  'get_goal',
  'update_goal',
  'list_agents',
  'list_subagent_models',
  'send_message',
  'todo_write',
  'wait_agent',
  'web_fetch',
])
const anchor = 'Most tools address one execution target:'
const markers = [
  'read-only resource target',
  'Discover before calling.',
  'target_invalid',
  'target_missing',
  'kind_not_allowed',
  'workspace_unknown',
  'workspace_ambiguous',
  'target_denied',
  '`pending` is not completion',
  '`reload_reply`',
]
interface Schema {
  readonly properties?: Record<string, unknown>
  readonly required?: readonly string[]
}
interface Tool {
  readonly name: string
  readonly description?: string
  readonly parameters?: Schema
  readonly input_schema?: Schema
}
interface Request {
  readonly model?: unknown
  readonly system?: unknown
  readonly messages?: readonly RawMessage[]
  readonly tools?: readonly unknown[]
}

function isRequest(value: unknown): value is Request {
  return (
    object(value) &&
    (value.messages === undefined ||
      (Array.isArray(value.messages) && value.messages.every(object))) &&
    (value.tools === undefined || Array.isArray(value.tools))
  )
}

export function readProviderRequest(file: string): Request {
  const body: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert(isRequest(body), `invalid provider request: ${file}`)
  return body
}

function isSchema(value: unknown): value is Schema {
  return (
    object(value) &&
    (value.properties === undefined || object(value.properties)) &&
    (value.required === undefined ||
      (Array.isArray(value.required) &&
        value.required.every((name: unknown) => typeof name === 'string')))
  )
}

function isTool(value: unknown): value is Tool {
  return (
    object(value) &&
    typeof value.name === 'string' &&
    (value.description === undefined || typeof value.description === 'string') &&
    (value.parameters === undefined || isSchema(value.parameters)) &&
    (value.input_schema === undefined || isSchema(value.input_schema))
  )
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
export function checkRequest(
  body: Request,
  mode: 'standard' | 'grimoire' | 'ptc',
  memory: 'root' | 'child' | 'disabled' = 'root',
  presentation = false,
  sourceDelete = false,
): void {
  const system = [
    text(body.system),
    ...(body.messages ?? [])
      .filter(({ role }) => role === 'system' || role === 'developer')
      .map(({ content }) => text(content)),
  ].join('\n')
  const remote = mode === 'grimoire'
  if (remote) {
    assert.doesNotMatch(system, /\bjob_output\b/u, 'obsolete native job guidance')
    if (!presentation || memory === 'child')
      assert.doesNotMatch(system, /`present`/u, 'delivery guidance without an active receiver')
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
  const memoryEnabled = remote && memory !== 'disabled'
  const workflow = remote ? system.slice(system.indexOf(anchor)) : ''
  assert.equal(workflow.includes('`recall`'), memoryEnabled, 'memory workflow visibility')
  if (memoryEnabled && memory === 'child')
    assert.match(workflow, /Report reusable verified findings.*with your normal result/u)
  const writer = memoryEnabled && memory === 'root'
  assert.equal(workflow.includes('`retain`'), writer, 'explicit save guidance')
  if (!writer)
    for (const name of memoryWrites) assert(!workflow.includes(`\`${name}\``), `${name} guidance`)
  if (!memoryEnabled)
    assert(
      !system.includes('<memories>') &&
        !(body.messages ?? []).some((message) => messageText(message).includes('<memories>')),
      'memory context delivered outside an enabled Grimoire Agent',
    )
  const tools = new Map<string, Tool>()
  for (const entry of body.tools ?? []) {
    assert(object(entry), 'provider tool entry is not an object')
    const tool = 'function' in entry ? entry.function : entry
    assert(isTool(tool), 'invalid provider tool declaration')
    assert(!tools.has(tool.name), `duplicate tool: ${tool.name}`)
    tools.set(tool.name, tool)
  }
  assert(
    !tools.has('result_read') && !tools.has('result_ls'),
    `${mode}: retired result tools must not be exposed`,
  )
  assert(
    !tools.has('mcp_reload') && !tools.has('lsp_reload'),
    `${mode}: retired reload tools must not be exposed`,
  )
  if (!memoryEnabled)
    for (const name of memoryTools) assert(!tools.has(name), `${mode}: unexpected memory ${name}`)
  if (!remote) {
    assert(!tools.has('code_mode'), `${mode}: unexpected Grimoire executor`)
    for (const name of names) {
      const tool = tools.get(name)
      if (!tool) continue
      assert(
        [
          'apply_patch',
          'edit',
          'glob',
          'grep',
          'job_kill',
          'present',
          'read',
          'subagent',
          'subagent_fork',
          'write',
        ].includes(name),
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
  const requiredField = remote ? 'path' : 'file_path'
  assert(
    schema && schema.required?.includes(requiredField) && schema.properties?.[requiredField],
    `read requires ${requiredField}`,
  )
  assert.equal(schema.properties[remote ? 'file_path' : 'path'], undefined, 'mixed read schemas')
  assert.equal(Object.hasOwn(schema.properties, 'target'), remote, 'wrong read target schema')
  if (!remote) return
  assert.deepEqual(schema.required?.toSorted(), ['path'], 'read requires only path')
  assert(Object.hasOwn(schema.properties, 'selector'), 'read selector schema missing')
  const exposed = names.filter(
    (name) =>
      (!memoryTools.has(name) || (memoryEnabled && (memory === 'root' || name === 'recall'))) &&
      (name !== 'present' || (presentation && memory !== 'child')),
  )
  for (const name of exposed) assert(tools.has(name), `missing catalog tool: ${name}`)
  for (const name of tools.keys()) {
    assert(exposed.includes(name) || hostTools.has(name), `unexpected tool: ${name}`)
  }
  assert.equal(names.length, 50, 'Grimoire declares 50 catalog tools')
  const executor = tools.get('code_mode')
  const executorSchema = executor?.parameters ?? executor?.input_schema
  assert.deepEqual(executorSchema?.required, ['code'], 'code_mode requires only code')
  const executorFields = executorSchema?.properties
  // oxlint-disable-next-line unicorn/no-array-sort -- Sort the fresh property keys in place.
  assert.deepEqual(Object.keys(executorFields ?? {}).sort(), [
    'code',
    'description',
    'reset',
    'run_in_background',
    'timeout_ms',
    'wait_ms',
  ])
  const {
    code,
    description,
    reset,
    run_in_background: background,
    timeout_ms: timeout,
    wait_ms: wait,
  } = executorFields ?? {}
  assert(
    object(code) &&
      object(description) &&
      object(reset) &&
      object(background) &&
      object(timeout) &&
      object(wait),
    'invalid code_mode field schema',
  )
  assert.equal(code.type, 'string')
  assert.equal(description.type, 'string')
  assert.equal(reset.type, 'boolean')
  assert.equal(background.type, 'boolean')
  assert(typeof timeout.type === 'string', 'code_mode timeout_ms schema has no type')
  assert.match(timeout.type, /^(integer|number)$/u)
  assert(typeof wait.type === 'string', 'code_mode wait_ms schema has no type')
  assert.match(wait.type, /^(integer|number)$/u)
  const requiredOf = (name: string): readonly string[] => {
    const tool = tools.get(name)
    return (tool?.parameters ?? tool?.input_schema)?.required ?? []
  }
  for (const name of names) {
    assert(!requiredOf(name).includes('timeout_ms'), `remote ${name} must not require timeout_ms`)
  }
  assert.deepEqual(requiredOf('reload'), [], 'reload defaults to all on the selected target')
  assert.deepEqual(
    requiredOf('reload_reply').toSorted(),
    ['decision', 'request'],
    'reload_reply requires only decision and request',
  )
  assert.deepEqual(requiredOf('shell').toSorted(), ['command'], 'shell requires only command')
  const shellFields = (tools.get('shell')?.parameters ?? tools.get('shell')?.input_schema)
    ?.properties
  assert(
    object(shellFields?.timeout_ms) && object(shellFields?.wait_ms),
    'shell timeout_ms and wait_ms schemas missing',
  )
  assert.match(tools.get('shell')?.description ?? '', /\btargetcall ls\b/u)
  assert.match(system, /\btargetcall ls\b/u)
  assert(system.includes('"$TARGETCALL_BIN"'), 'missing shell command collision guidance')
  assert.deepEqual(requiredOf('glob').toSorted(), ['pattern'], 'glob requires only pattern')
  assert.deepEqual(requiredOf('grep').toSorted(), ['pattern'], 'grep requires only pattern')
  assert.deepEqual(
    requiredOf('mcp_tool_call').toSorted(),
    ['server', 'tool'],
    'mcp_tool_call requires server and tool',
  )
  if (memoryEnabled) {
    const checkMemoryTool = (name: string, fields: readonly string[], required = fields) => {
      const tool = tools.get(name)
      const properties = (tool?.parameters ?? tool?.input_schema)?.properties
      assert(properties, `missing ${name} schema`)
      // oxlint-disable-next-line unicorn/no-array-sort -- Sort the fresh property keys in place.
      assert.deepEqual(Object.keys(properties).sort(), fields, `${name} fields`)
      assert.deepEqual(requiredOf(name).toSorted(), required, `${name} required fields`)
      const { targets } = properties
      assert(object(targets) && object(targets.items), `${name} targets schema`)
      assert.equal(targets.type, 'array', `${name} targets type`)
      assert.equal(targets.items.type, 'string', `${name} target item type`)
      // dsh's schema dialect carries the non-empty rule in model-facing text.
      assert(typeof targets.description === 'string', `${name} targets guidance`)
      assert.match(targets.description, /non-empty/iu)
      return properties
    }
    const { match } = checkMemoryTool(
      'recall',
      ['limit', 'match', 'query', 'receipt', 'selector', 'targets'],
      [],
    )
    assert(object(match))
    assert.equal(match.type, 'string')
    assert(Array.isArray(match.enum))
    assert.deepEqual(new Set(match.enum), new Set(['all', 'any']))
    if (writer) {
      checkMemoryTool('retain', ['targets', 'text'])
      checkMemoryTool('memory_edit', ['id', 'revision', 'targets', 'text'])
      checkMemoryTool('forget', ['id', 'revision', 'targets'])
      const { scope } = checkMemoryTool(
        'memory_delete',
        sourceDelete ? ['id', 'revision', 'scope', 'targets'] : ['id', 'revision', 'targets'],
      )
      if (sourceDelete) {
        assert(object(scope) && Array.isArray(scope.enum))
        assert.equal(scope.type, 'string')
        assert.deepEqual(new Set(scope.enum), new Set(['record', 'source']))
      }
    }
  }
  const getter = tools.get('get_default_target')
  const getterParams = getter?.parameters ?? getter?.input_schema
  assert(getterParams, 'get_default_target schema missing')
  assert.deepEqual(getterParams.properties ?? {}, {}, 'get_default_target takes no arguments')
  assert.deepEqual(getterParams.required ?? [], [], 'get_default_target requires no arguments')
  const child = tools.get('subagent')
  const params = child?.parameters ?? child?.input_schema
  assert.deepEqual(params?.required?.toSorted(), ['description', 'permissions', 'prompt'])
  const defaultTarget = params?.properties?.default_target
  assert(object(defaultTarget), 'missing subagent default target schema')
  assert.equal(defaultTarget.type, 'string')
  const policy = params?.properties?.permissions
  assert(object(policy) && object(policy.properties), 'missing subagent permissions schema')
  assert.equal(policy.additionalProperties, false)
  const { allow, deny } = policy.properties
  for (const rule of [allow, deny]) {
    assert(object(rule) && object(rule.items), 'invalid subagent permission list schema')
    assert.equal(rule.type, 'array')
    assert.equal(rule.items.type, 'string')
  }
  assert(object(allow) && typeof allow.description === 'string')
  assert.match(allow.description, /omitted allows every target before deny/u)
  for (const field of ['name', 'provider', 'model', 'reasoning_effort']) {
    assert(object(params?.properties?.[field]), `missing subagent ${field} schema`)
  }
  const forked = tools.get('subagent_fork')
  const forkParams = forked?.parameters ?? forked?.input_schema
  assert.deepEqual(
    forkParams?.required?.toSorted(),
    ['description', 'permissions', 'prompt'],
    'subagent_fork required fields',
  )
}

/** Keep counts separate for first and later requests, including the final text turn. */
export function auditProviderSurface(
  logDir: string,
  runId: string,
  standard: boolean,
  expectedParent: number,
  expectedChild: number,
  { memoryEnabled = true, presentation = false, sourceDelete = false } = {},
): void {
  const rows = requests(logDir, runId)
  const child = rows.filter(({ delegated }) => delegated).length
  const parent = rows.length - child
  assert.equal(parent, expectedParent, `${runId}: missing or extra parent requests`)
  assert.equal(child, expectedChild, `${runId}: missing or extra child requests`)
  assert(parent > 0, 'no parent provider requests')
  const mode = standard ? 'standard' : 'grimoire'
  for (const { index, kind, delegated } of rows) {
    assert.notEqual(
      kind,
      'script_error',
      `${runId}: scripted transform failed at request ${String(index)}`,
    )
    const file = requestFile(logDir, runId, index)
    try {
      const memory = memoryEnabled ? (delegated ? 'child' : 'root') : 'disabled'
      checkRequest(readProviderRequest(file), mode, memory, presentation, sourceDelete)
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
