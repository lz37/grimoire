import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { getExePath } from '@pkl-community/pkl'

type Parameter = {
  type: 'string' | 'integer' | 'boolean' | 'object' | 'array'
  description?: string | null
  enum?: string[]
  minimum?: number | null
  maximum?: number | null
  default?: number | null
  additionalProperties?: boolean
  properties?: Record<string, Parameter>
  required?: string[]
  items?: Parameter
  minItems?: number | null
  kinds?: string[]
  profile?: 'logical' | 'image'
}

type Advisory = {
  kind: string
  delivery: 'sync' | 'async'
  occurrence: 'always' | 'conditional'
  trigger: string
  condition: string
  carries: string
  wake_idle: boolean
}

type Contract = {
  name: string
  description: string
  adapter: string
  execution: 'sync' | 'async' | 'by_parameter'
  execution_parameter?: string | null
  interruptible: boolean
  parameters: Record<string, Parameter>
  required: string[]
  resultable: boolean
  next_selectable: boolean
  advisories: Advisory[]
  source_delete?: {
    description: string
    parameters: Record<string, Parameter>
    required: string[]
  } | null
}

function isContract(value: unknown): value is Contract {
  if (typeof value !== 'object' || value === null) return false
  return (
    'name' in value &&
    typeof value.name === 'string' &&
    'description' in value &&
    typeof value.description === 'string' &&
    'adapter' in value &&
    typeof value.adapter === 'string' &&
    'execution' in value &&
    typeof value.execution === 'string' &&
    ['sync', 'async', 'by_parameter'].includes(value.execution) &&
    'interruptible' in value &&
    typeof value.interruptible === 'boolean' &&
    'parameters' in value &&
    typeof value.parameters === 'object' &&
    value.parameters !== null &&
    'required' in value &&
    Array.isArray(value.required) &&
    value.required.every((entry) => typeof entry === 'string') &&
    'resultable' in value &&
    typeof value.resultable === 'boolean' &&
    'next_selectable' in value &&
    typeof value.next_selectable === 'boolean' &&
    'advisories' in value &&
    Array.isArray(value.advisories)
  )
}

type TargetKind = 'global' | 'node' | 'workspace'
type SelectorProfile = NonNullable<Parameter['profile']>
type ExpectedTool = readonly [
  adapter: string,
  target: readonly TargetKind[] | null,
  selector: SelectorProfile | null,
  nextSelectable: boolean,
  resultable: boolean,
]

const ALL_TARGETS = ['global', 'node', 'workspace'] as const
const NODE_WORKSPACE_TARGETS = ['node', 'workspace'] as const
const WORKSPACE_TARGET = ['workspace'] as const
const GLOBAL_NODE_TARGETS = ['global', 'node'] as const
const NODE_TARGET = ['node'] as const

const EXPECTED_TOOLS: Record<string, ExpectedTool> = {
  apply_patch: ['fs.apply_patch', NODE_WORKSPACE_TARGETS, null, false, false],
  present: ['fs.present', NODE_WORKSPACE_TARGETS, null, false, false],
  transfer: ['transfer.run', null, null, false, true],
  subagent_fork: ['subagent.fork', null, null, false, false],
  code_mode: ['code_mode.run', null, null, false, true],
  delete: ['fs.delete', ALL_TARGETS, null, false, false],
  edit: ['fs.edit', ALL_TARGETS, null, false, false],
  forget: ['memory.forget', null, null, false, false],
  get_default_target: ['default_target.get', null, null, false, false],
  glob: ['fs.glob', NODE_WORKSPACE_TARGETS, 'logical', true, false],
  grep: ['fs.grep', NODE_WORKSPACE_TARGETS, 'logical', true, false],
  job_kill: ['job.kill', NODE_WORKSPACE_TARGETS, null, false, false],
  job_ls: ['job.list', null, 'logical', true, false],
  lsp_capabilities: ['lsp.capabilities', WORKSPACE_TARGET, 'logical', true, false],
  lsp_code_actions: ['lsp.code_actions', WORKSPACE_TARGET, 'logical', true, false],
  lsp_definition: ['lsp.definition', WORKSPACE_TARGET, 'logical', true, false],
  lsp_diagnostics: ['lsp.diagnostics', WORKSPACE_TARGET, 'logical', true, false],
  lsp_hover: ['lsp.hover', WORKSPACE_TARGET, 'logical', true, false],
  lsp_implementation: ['lsp.implementation', WORKSPACE_TARGET, 'logical', true, false],
  lsp_ls: ['lsp.list', WORKSPACE_TARGET, 'logical', true, false],
  lsp_references: ['lsp.references', WORKSPACE_TARGET, 'logical', true, false],
  lsp_rename: ['lsp.rename', WORKSPACE_TARGET, null, false, false],
  lsp_rename_file: ['lsp.rename_file', WORKSPACE_TARGET, null, false, false],
  lsp_request: ['lsp.request', WORKSPACE_TARGET, null, false, true],
  lsp_stat: ['lsp.status', WORKSPACE_TARGET, 'logical', true, false],
  lsp_symbols: ['lsp.symbols', WORKSPACE_TARGET, 'logical', true, false],
  lsp_type_definition: ['lsp.type_definition', WORKSPACE_TARGET, 'logical', true, false],
  mcp_ls: ['mcp.list', ALL_TARGETS, 'logical', true, false],
  mcp_res: ['mcp.resource', ALL_TARGETS, 'logical', true, false],
  mcp_res_ls: ['mcp.resources', ALL_TARGETS, 'logical', true, false],
  mcp_tool_call: ['mcp.tool_call', ALL_TARGETS, null, false, true],
  mcp_tool_describe: ['mcp.tool_describe', ALL_TARGETS, 'logical', true, false],
  memory_delete: ['memory.delete', null, null, false, false],
  memory_edit: ['memory.edit', null, null, false, false],
  node_info: ['node.info', GLOBAL_NODE_TARGETS, 'logical', true, false],
  node_ls: ['node.list', null, 'logical', true, false],
  read: ['fs.read', ALL_TARGETS, 'image', true, false],
  recall: ['memory.recall', null, 'logical', false, true],
  reload: ['target.reload', ALL_TARGETS, null, false, false],
  reload_reply: ['reload.reply', null, null, false, false],
  retain: ['memory.retain', null, null, false, false],
  set_default_target: ['default_target.set', ALL_TARGETS, null, false, false],
  shell: ['shell.run', NODE_WORKSPACE_TARGETS, null, false, true],
  subagent: ['subagent.start', null, null, false, false],
  wait: ['wait.settle', null, null, false, false],
  write: ['fs.write', ALL_TARGETS, null, false, false],
  ws_close: ['workspace.close', WORKSPACE_TARGET, null, false, false],
  ws_ls: ['workspace.list', NODE_TARGET, 'logical', true, false],
  ws_open: ['workspace.open', NODE_TARGET, null, false, false],
  ws_stat: ['workspace.status', WORKSPACE_TARGET, 'logical', true, false],
}

const EXPECTED_TARGET_KINDS: Record<string, readonly TargetKind[]> = {
  'forget.targets[]': ALL_TARGETS,
  'job_ls.targets[]': NODE_WORKSPACE_TARGETS,
  'memory_delete.targets[]': ALL_TARGETS,
  'memory_edit.targets[]': ALL_TARGETS,
  'recall.targets[]': ALL_TARGETS,
  'retain.targets[]': ALL_TARGETS,
  'subagent.default_target': ALL_TARGETS,
  'subagent.permissions.allow[]': ALL_TARGETS,
  'subagent.permissions.deny[]': ALL_TARGETS,
  'subagent_fork.default_target': ALL_TARGETS,
  'subagent_fork.permissions.allow[]': ALL_TARGETS,
  'subagent_fork.permissions.deny[]': ALL_TARGETS,
  'transfer.from.target': NODE_WORKSPACE_TARGETS,
  'transfer.to.target': NODE_WORKSPACE_TARGETS,
  'wait.jobs[].target': NODE_WORKSPACE_TARGETS,
}
const EXPECTED_SELECTOR_PROFILES: Record<string, SelectorProfile> = {}
for (const [name, expected] of Object.entries(EXPECTED_TOOLS)) {
  const target = expected[1]
  if (target) EXPECTED_TARGET_KINDS[`${name}.target`] = target
  const selector = expected[2]
  if (selector) EXPECTED_SELECTOR_PROFILES[`${name}.selector`] = selector
}

const EXPECTED_REQUIRED_FIELDS: Record<string, readonly string[]> = {
  apply_patch: ['input'],
  present: ['files'],
  subagent_fork: ['description', 'permissions', 'prompt'],
  transfer: ['from', 'to'],
  code_mode: ['code'],
  delete: ['path'],
  edit: ['new_string', 'old_string', 'path'],
  forget: ['id', 'revision', 'targets'],
  get_default_target: [],
  glob: ['pattern'],
  grep: ['pattern'],
  job_kill: ['id'],
  job_ls: [],
  lsp_capabilities: [],
  lsp_code_actions: ['line', 'path'],
  lsp_definition: ['line', 'path'],
  lsp_diagnostics: ['path'],
  lsp_hover: ['column', 'line', 'path'],
  lsp_implementation: ['line', 'path'],
  lsp_ls: [],
  lsp_references: ['column', 'line', 'path'],
  lsp_rename: ['line', 'new_name', 'path'],
  lsp_rename_file: ['new_name', 'path'],
  lsp_request: ['query'],
  lsp_stat: [],
  lsp_symbols: ['path'],
  lsp_type_definition: ['line', 'path'],
  mcp_ls: [],
  mcp_res: ['server', 'uri'],
  mcp_res_ls: ['server'],
  mcp_tool_call: ['server', 'tool'],
  mcp_tool_describe: ['server', 'tool'],
  memory_delete: ['id', 'revision', 'targets'],
  memory_edit: ['id', 'revision', 'targets', 'text'],
  node_info: [],
  node_ls: [],
  read: ['path'],
  recall: [],
  reload: [],
  reload_reply: ['decision', 'request'],
  retain: ['targets', 'text'],
  set_default_target: [],
  shell: ['command'],
  subagent: ['description', 'permissions', 'prompt'],
  wait: [],
  write: ['content', 'path'],
  ws_close: [],
  ws_ls: [],
  ws_open: ['path'],
  ws_stat: [],
}

const toolsDirectory = fileURLToPath(new URL('./tools/', import.meta.url))
const files = readdirSync(toolsDirectory)
  .filter((file) => file.endsWith('.pkl'))
  .toSorted()
const contracts = files.map((file) => {
  const output = execFileSync(getExePath(), ['eval', '-f', 'json', join(toolsDirectory, file)], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  const parsed: unknown = JSON.parse(output)
  if (!isContract(parsed)) throw new Error(`${file}: invalid tool contract`)
  const contract = parsed
  assert.equal(contract.name, basename(file, '.pkl'), `${file}: name must match its filename`)
  return contract
})
const byName = new Map(contracts.map((contract) => [contract.name, contract]))

function getContract(name: string): Contract {
  const found = byName.get(name)
  assert.ok(found, `missing contract: ${name}`)
  return found
}

function visitParameter(
  parameter: Parameter,
  path: string,
  visit: (parameter: Parameter, path: string) => void,
) {
  visit(parameter, path)
  if (parameter.properties) visitParameters(parameter.properties, visit, path)
  if (parameter.items) visitParameter(parameter.items, `${path}[]`, visit)
}

function visitParameters(
  parameters: Record<string, Parameter>,
  visit: (parameter: Parameter, path: string) => void,
  owner: string,
) {
  for (const [name, parameter] of Object.entries(parameters)) {
    visitParameter(parameter, `${owner}.${name}`, visit)
  }
}

function validateParameter(parameter: Parameter, path: string) {
  for (const key of Object.keys(parameter)) {
    assert.ok(
      [
        'type',
        'description',
        'enum',
        'minimum',
        'maximum',
        'default',
        'additionalProperties',
        'properties',
        'required',
        'items',
        'minItems',
        'kinds',
        'profile',
      ].includes(key),
      `${path}: undeclared parameter field ${key}`,
    )
  }
  assert.ok(['string', 'integer', 'boolean', 'object', 'array'].includes(parameter.type), path)
  assert.ok(parameter.description == null || typeof parameter.description === 'string', path)
  if (parameter.type === 'integer' && parameter.minimum != null && parameter.maximum != null) {
    assert.ok(parameter.minimum <= parameter.maximum, `${path}: reversed integer bounds`)
  }
  if ('default' in parameter) {
    assert.equal(parameter.type, 'integer', `${path}: defaults belong only to integers`)
    if (parameter.default != null) {
      assert.equal(typeof parameter.default, 'number', `${path}: default must be a number or null`)
      assert.ok(Number.isSafeInteger(parameter.default), `${path}: default must be an integer`)
      if (parameter.minimum != null) {
        assert.ok(parameter.default >= parameter.minimum, `${path}: default is below minimum`)
      }
      if (parameter.maximum != null) {
        assert.ok(parameter.default <= parameter.maximum, `${path}: default is above maximum`)
      }
    }
  }
  if (parameter.type === 'object') {
    assert.equal(typeof parameter.additionalProperties, 'boolean', path)
    for (const required of parameter.required ?? []) {
      assert.ok(parameter.properties?.[required], `${path}: unknown required property ${required}`)
    }
  }
  if (parameter.type === 'array') assert.ok(parameter.items, `${path}: array items are required`)
  if (parameter.minItems != null) {
    assert.equal(parameter.type, 'array', `${path}: minItems belongs only to arrays`)
    assert.ok(Number.isSafeInteger(parameter.minItems) && parameter.minItems >= 0, path)
  }
  if (parameter.kinds) {
    assert.equal(parameter.type, 'string', `${path}: kinds belong only to target strings`)
    assert.ok(parameter.kinds.length > 0, `${path}: target kinds cannot be empty`)
    for (const kind of parameter.kinds) {
      assert.ok(['global', 'node', 'workspace'].includes(kind), `${path}: invalid kind ${kind}`)
    }
  }
  if (parameter.profile) {
    assert.equal(parameter.type, 'array', `${path}: profiles belong only to selector arrays`)
    assert.ok(['logical', 'image'].includes(parameter.profile), path)
  }
}

void test('the Pkl catalog is unique by name and adapter with valid nested schemas', () => {
  assert.deepEqual([...byName.keys()].toSorted(), Object.keys(EXPECTED_TOOLS).toSorted())
  assert.equal(new Set(contracts.map(({ name }) => name)).size, contracts.length)
  assert.equal(new Set(contracts.map(({ adapter }) => adapter)).size, contracts.length)
  assert.equal(byName.has('result_ls'), false)
  assert.equal(byName.has('result_read'), false)
  assert.equal(byName.has('ws_reload'), false)
  assert.equal(byName.has('lsp_reload'), false)
  assert.equal(byName.has('mcp_reload'), false)
  assert.equal(byName.has('mcp_call'), false)
  assert.equal(byName.has('mcp_describe'), false)
  for (const item of contracts) {
    assert.equal(Object.hasOwn(item.parameters, 'timeout'), false, item.name)
    const expected = EXPECTED_TOOLS[item.name]
    assert.ok(expected, item.name)
    assert.equal(item.adapter, expected[0], item.name)
    assert.equal(item.next_selectable, expected[3], item.name)
    assert.equal(item.resultable, expected[4], item.name)
    if (item.next_selectable) assert.equal(item.parameters.selector?.type, 'array', item.name)
    assert.equal(item.resultable && item.next_selectable, false, item.name)
    assert.equal(typeof item.description, 'string', item.name)
    assert.ok(item.description.length > 0, item.name)
    for (const required of item.required) {
      assert.ok(item.parameters[required], `${item.name}: unknown required parameter ${required}`)
    }

    const actualTargets: Record<string, string[]> = {}
    const actualSelectors: Record<string, SelectorProfile> = {}
    visitParameters(
      item.parameters,
      (parameter, path) => {
        validateParameter(parameter, path)
        if (parameter.kinds) actualTargets[path] = parameter.kinds
        if (parameter.profile) actualSelectors[path] = parameter.profile
      },
      item.name,
    )
    const targetPaths = Object.keys(EXPECTED_TARGET_KINDS)
      .filter((path) => path.startsWith(`${item.name}.`))
      .toSorted()
    assert.deepEqual(Object.keys(actualTargets).toSorted(), targetPaths, item.name)
    for (const path of targetPaths) {
      assert.deepEqual(actualTargets[path], EXPECTED_TARGET_KINDS[path], `${item.name}: ${path}`)
    }
    const selectorPaths = Object.keys(EXPECTED_SELECTOR_PROFILES)
      .filter((path) => path.startsWith(`${item.name}.`))
      .toSorted()
    assert.deepEqual(Object.keys(actualSelectors).toSorted(), selectorPaths, item.name)
    for (const path of selectorPaths) {
      assert.equal(actualSelectors[path], EXPECTED_SELECTOR_PROFILES[path], `${item.name}: ${path}`)
    }
  }
})

void test('get_default_target is a no-argument Agent state read, not a target method', () => {
  const getter = getContract('get_default_target')
  assert.equal(getter.adapter, 'default_target.get')
  assert.deepEqual(Object.keys(getter.parameters), [])
  assert.deepEqual(getter.required, [])
  assert.equal(getter.execution, 'sync')
  assert.equal(getter.execution_parameter ?? null, null)
  assert.equal(getter.interruptible, false)
  assert.equal(getter.next_selectable, false)
  assert.equal(getter.resultable, false)
  assert.deepEqual(getter.advisories, [])
  for (const field of ['target', 'agent_id', 'selector', 'timeout_ms']) {
    assert.equal(Object.hasOwn(getter.parameters, field), false, field)
  }
})

void test('memory declares non-empty target lists and extends deletion only with source capability', () => {
  const fields = {
    forget: ['id', 'revision', 'targets'],
    memory_delete: ['id', 'revision', 'targets'],
    memory_edit: ['id', 'revision', 'targets', 'text'],
    recall: ['limit', 'match', 'query', 'receipt', 'selector', 'targets'],
    retain: ['targets', 'text'],
  }
  for (const [name, expected] of Object.entries(fields)) {
    const { parameters } = getContract(name)
    assert.deepEqual(Object.keys(parameters).toSorted(), expected, name)
    assert.equal(parameters.targets.type, 'array', name)
    assert.equal(parameters.targets.minItems, 1, name)
    assert.equal(parameters.targets.items?.type, 'string', name)
  }
  const { limit, match, receipt } = getContract('recall').parameters
  assert.equal(limit.type, 'integer')
  assert.equal(limit.minimum, 1)
  assert.equal(limit.maximum ?? null, null)
  assert.equal(limit.default ?? null, null)
  assert.equal(receipt.type, 'string')
  assert.deepEqual(match.enum, ['any', 'all'])
  assert.deepEqual(
    contracts.filter(({ source_delete }) => source_delete != null).map(({ name }) => name),
    ['memory_delete'],
  )
  const extension = getContract('memory_delete').source_delete
  assert.ok(extension)
  assert.deepEqual(Object.keys(extension.parameters), ['scope'])
  assert.deepEqual(extension.required, ['scope'])
  assert.deepEqual(extension.parameters.scope.enum, ['record', 'source'])
  validateParameter(extension.parameters.scope, 'memory_delete.source_delete.scope')
})

void test('execution, result, next, and interruption sets match the frozen contract', () => {
  const expectedNext = Object.entries(EXPECTED_TOOLS)
    .filter(([, expected]) => expected[3])
    .map(([name]) => name)
    .toSorted()
  assert.deepEqual(
    contracts.filter(({ next_selectable }) => next_selectable).map(({ name }) => name),
    expectedNext,
  )
  assert.deepEqual(
    contracts.filter(({ resultable }) => resultable).map(({ name }) => name),
    ['code_mode', 'lsp_request', 'mcp_tool_call', 'recall', 'shell', 'transfer'],
  )
  assert.deepEqual(
    contracts.filter(({ interruptible }) => interruptible).map(({ name }) => name),
    ['wait'],
  )
  for (const item of contracts) {
    if (item.name === 'subagent' || item.name === 'subagent_fork') {
      assert.equal(item.execution, 'async')
      assert.equal(item.execution_parameter ?? null, null)
    } else if (['code_mode', 'shell', 'transfer'].includes(item.name)) {
      assert.equal(item.parameters.wait_ms?.default, 30_000)
      assert.equal(item.parameters.wait_ms?.minimum, 1)
      assert.equal(item.execution, 'by_parameter')
      assert.equal(item.execution_parameter, 'run_in_background')
      assert.equal(item.parameters.run_in_background?.type, 'boolean')
    } else {
      assert.equal(item.execution, 'sync', item.name)
      assert.equal(item.execution_parameter ?? null, null, item.name)
    }
    assert.equal(item.interruptible, item.name === 'wait', item.name)
  }
})

void test('advisory producers, kinds, payloads, delivery, and wake policy are exact', () => {
  const expected: Record<
    string,
    readonly (readonly [string, string, string, string, string, boolean])[]
  > = {
    edit: [
      [
        'lsp-diagnostics',
        'workspace_mutation_succeeded',
        'lsp_diagnostics',
        'sync',
        'conditional',
        false,
      ],
      ['lsp-config', 'workspace_mutation_succeeded', 'lsp_config', 'sync', 'conditional', false],
      ['retry', 'edit_ambiguous', 'retry_matches', 'sync', 'always', false],
    ],
    write: [
      [
        'lsp-diagnostics',
        'workspace_mutation_succeeded',
        'lsp_diagnostics',
        'sync',
        'conditional',
        false,
      ],
      ['lsp-config', 'workspace_mutation_succeeded', 'lsp_config', 'sync', 'conditional', false],
    ],
    ws_open: [
      ['lsp-config', 'workspace_open_succeeded', 'lsp_config', 'sync', 'conditional', false],
      [
        'mcp_startup',
        'workspace_mcp_start_settled',
        'mcp_server_statuses',
        'sync',
        'always',
        false,
      ],
    ],
    shell: [
      [
        'job_finished',
        'background_job_terminal_result_closed',
        'result_id',
        'async',
        'conditional',
        true,
      ],
    ],
    subagent: [['subagent_finished', 'subagent_terminal', 'final_result', 'async', 'always', true]],
  }
  expected.apply_patch = expected.write
  expected.subagent_fork = expected.subagent
  expected.code_mode = expected.shell
  expected.transfer = expected.shell
  assert.deepEqual(
    contracts.filter(({ advisories }) => advisories.length > 0).map(({ name }) => name),
    Object.keys(expected).toSorted(),
  )
  for (const item of contracts) {
    const actual = item.advisories.map((advisory) => {
      assert.ok(advisory.trigger.length > 0, `${item.name}: trigger is required`)
      assert.ok(advisory.condition.length > 0, `${item.name}: condition is required`)
      return [
        advisory.kind,
        advisory.trigger,
        advisory.carries,
        advisory.delivery,
        advisory.occurrence,
        advisory.wake_idle,
      ]
    })
    assert.deepEqual(actual, expected[item.name] ?? [], item.name)
  }
  assert.deepEqual(getContract('delete').advisories, [])
  assert.deepEqual(getContract('wait').advisories, [])
})

void test('code_mode declares only its active schema and no stale draft remains', () => {
  assert.equal(existsSync(join(toolsDirectory, 'drafts', 'code_mode.pkl')), false)
  const item = getContract('code_mode')
  assert.equal(item.adapter, 'code_mode.run')
  assert.equal(item.execution, 'by_parameter')
  assert.equal(item.resultable, true)
  assert.equal(item.next_selectable, false)
  assert.deepEqual(item.required, ['code'])
  assert.deepEqual(Object.keys(item.parameters).toSorted(), [
    'code',
    'description',
    'reset',
    'run_in_background',
    'timeout_ms',
    'wait_ms',
  ])
  const code = item.parameters.code
  assert.ok(code)
  assert.equal(code.type, 'string')
  const timeout = item.parameters.timeout_ms
  assert.ok(timeout)
  assert.equal(timeout.type, 'integer')
  assert.equal(timeout.minimum, 1)
  assert.equal(timeout.maximum, 2147478647)
  assert.equal(Object.hasOwn(timeout, 'default'), false)
  const reset = item.parameters.reset
  assert.ok(reset)
  assert.equal(reset.type, 'boolean')
  for (const field of ['target', 'selector']) {
    assert.equal(Object.hasOwn(item.parameters, field), false, field)
  }
  assert.ok(item.advisories.some(({ kind }) => kind === 'job_finished'))
})

void test('all LSP tools are workspace-only with bounded optional timeout defaults', () => {
  const lspTools = contracts.filter(({ name }) => name.startsWith('lsp_'))
  assert.equal(lspTools.length, 14)
  for (const item of lspTools) {
    assert.deepEqual(item.parameters.target?.kinds, ['workspace'], item.name)
    assert.equal(
      item.required.includes('timeout_ms'),
      false,
      `${item.name}: timeout must be optional`,
    )
    const timeout = item.parameters.timeout_ms
    assert.ok(timeout, item.name)
    assert.equal(timeout.type, 'integer', item.name)
    assert.equal(timeout.minimum, 5000, item.name)
    assert.equal(timeout.maximum, 300000, item.name)
    const expected = item.name === 'lsp_diagnostics' ? 60_000 : 30_000
    assert.equal(timeout.default, expected, `${item.name}: timeout default`)
  }
})

void test('optional timeouts keep their declared defaults and units', () => {
  const expected: Record<
    string,
    { minimum: number; maximum: number | null; default: number | null }
  > = {
    code_mode: { minimum: 1, maximum: 2147478647, default: null },
    reload: { minimum: 1, maximum: 2147478647, default: 60000 },
    mcp_tool_call: { minimum: 1, maximum: 2147478647, default: 120000 },
    shell: { minimum: 1, maximum: 2147478647, default: 120000 },
    transfer: { minimum: 1, maximum: 86400000, default: 600000 },
    wait: { minimum: 1, maximum: 600000, default: null },
    ws_close: { minimum: 1, maximum: 2147478647, default: 10000 },
  }
  for (const [name, spec] of Object.entries(expected)) {
    const item = getContract(name)
    assert.equal(item.required.includes('timeout_ms'), false, `${name}: timeout must be optional`)
    const timeout = item.parameters.timeout_ms
    assert.ok(timeout, name)
    assert.equal(timeout.type, 'integer', name)
    assert.equal(timeout.minimum, spec.minimum, name)
    assert.equal(timeout.maximum ?? null, spec.maximum, name)
    assert.equal(timeout.default ?? null, spec.default, name)
  }
  assert.deepEqual(
    contracts.filter(({ required }) => required.includes('timeout_ms')).map(({ name }) => name),
    [],
  )
})

void test('shell opts out of foreground state without exposing a session or changing job admission', () => {
  const shell = getContract('shell')
  assert.equal(shell.parameters.fresh?.type, 'boolean')
  assert.equal(shell.required.includes('fresh'), false)
  assert.equal(shell.parameters.session, undefined)
  assert.equal(shell.execution_parameter, 'run_in_background')
})

void test('remaining required fields stay exact after optional timeout, workdir, and path defaults', () => {
  assert.deepEqual(
    Object.keys(EXPECTED_REQUIRED_FIELDS).toSorted(),
    Object.keys(EXPECTED_TOOLS).toSorted(),
  )
  for (const item of contracts) {
    assert.deepEqual(
      item.required.toSorted(),
      [...EXPECTED_REQUIRED_FIELDS[item.name]].toSorted(),
      item.name,
    )
  }
})

void test('cross-tool descriptions quote exact tool names at every schema depth', () => {
  const ordinaryVerbs: Record<string, true> = { delete: true, read: true, wait: true }
  const references = [...byName.keys()].filter((name) => !ordinaryVerbs[name])
  const check = (text: string | null | undefined, owner: string, selfName: string) => {
    if (!text) return
    for (const name of references) {
      if (name === selfName) continue
      const expression = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g')
      for (let match = expression.exec(text); match !== null; match = expression.exec(text)) {
        const index: number = match.index
        assert.equal(text[index - 1], '`', `${owner}: unquoted tool reference ${name}`)
        assert.equal(text[index + name.length], '`', `${owner}: unquoted tool reference ${name}`)
      }
    }
  }
  for (const item of contracts) {
    check(item.description, `${item.name}.description`, item.name)
    visitParameters(
      item.parameters,
      (parameter, path) => check(parameter.description, `${path}.description`, item.name),
      item.name,
    )
  }
})
