import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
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
  additionalProperties?: boolean
  properties?: Record<string, Parameter>
  required?: string[]
  items?: Parameter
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
  delete: ['fs.delete', ALL_TARGETS, null, false, false],
  edit: ['fs.edit', ALL_TARGETS, null, false, false],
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
  lsp_reload: ['lsp.reload', WORKSPACE_TARGET, null, false, false],
  lsp_rename: ['lsp.rename', WORKSPACE_TARGET, null, false, false],
  lsp_rename_file: ['lsp.rename_file', WORKSPACE_TARGET, null, false, false],
  lsp_request: ['lsp.request', WORKSPACE_TARGET, null, false, true],
  lsp_stat: ['lsp.status', WORKSPACE_TARGET, 'logical', true, false],
  lsp_symbols: ['lsp.symbols', WORKSPACE_TARGET, 'logical', true, false],
  lsp_type_definition: ['lsp.type_definition', WORKSPACE_TARGET, 'logical', true, false],
  mcp_ls: ['mcp.list', ALL_TARGETS, 'logical', true, false],
  mcp_reload: ['mcp.reload', ALL_TARGETS, null, false, false],
  mcp_res: ['mcp.resource', ALL_TARGETS, 'logical', true, false],
  mcp_res_ls: ['mcp.resources', ALL_TARGETS, 'logical', true, false],
  mcp_tool_call: ['mcp.tool_call', ALL_TARGETS, null, false, true],
  mcp_tool_describe: ['mcp.tool_describe', ALL_TARGETS, 'logical', true, false],
  node_info: ['node.info', GLOBAL_NODE_TARGETS, 'logical', true, false],
  node_ls: ['node.list', null, 'logical', true, false],
  read: ['fs.read', ALL_TARGETS, 'image', true, false],
  result_ls: ['result.list', ALL_TARGETS, 'logical', true, false],
  result_read: ['result.read', ALL_TARGETS, 'logical', true, false],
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
  'job_ls.targets[]': NODE_WORKSPACE_TARGETS,
  'subagent.default_target': ALL_TARGETS,
  'subagent.permissions.allow[]': ALL_TARGETS,
  'subagent.permissions.deny[]': ALL_TARGETS,
  'wait.jobs[].target': NODE_WORKSPACE_TARGETS,
}
const EXPECTED_SELECTOR_PROFILES: Record<string, SelectorProfile> = {}
for (const [name, expected] of Object.entries(EXPECTED_TOOLS)) {
  const target = expected[1]
  if (target) EXPECTED_TARGET_KINDS[`${name}.target`] = target
  const selector = expected[2]
  if (selector) EXPECTED_SELECTOR_PROFILES[`${name}.selector`] = selector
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
        'additionalProperties',
        'properties',
        'required',
        'items',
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
  if (parameter.type === 'object') {
    assert.equal(typeof parameter.additionalProperties, 'boolean', path)
    for (const required of parameter.required ?? []) {
      assert.ok(parameter.properties?.[required], `${path}: unknown required property ${required}`)
    }
  }
  if (parameter.type === 'array') assert.ok(parameter.items, `${path}: array items are required`)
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

void test('the Pkl catalog is a unique 42-tool contract with valid nested schemas', () => {
  assert.equal(contracts.length, 42)
  assert.deepEqual([...byName.keys()].toSorted(), Object.keys(EXPECTED_TOOLS).toSorted())
  assert.equal(new Set(contracts.map(({ name }) => name)).size, 42)
  assert.equal(new Set(contracts.map(({ adapter }) => adapter)).size, 42)
  assert.equal(byName.has('ws_reload'), false)
  assert.equal(byName.has('mcp_call'), false)
  assert.equal(byName.has('mcp_describe'), false)
  for (const item of contracts) {
    const expected = EXPECTED_TOOLS[item.name]
    assert.ok(expected, item.name)
    assert.equal(item.adapter, expected[0], item.name)
    assert.equal(item.next_selectable, expected[3], item.name)
    assert.equal(item.resultable, expected[4], item.name)
    assert.equal(item.next_selectable, Boolean(item.parameters.selector), item.name)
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
  for (const field of ['target', 'agent_id', 'selector', 'timeout']) {
    assert.equal(Object.hasOwn(getter.parameters, field), false, field)
  }
})

void test('execution, result, next, and interruption sets match the frozen contract', () => {
  const expectedNext = Object.entries(EXPECTED_TOOLS)
    .filter(([, expected]) => expected[3])
    .map(([name]) => name)
    .toSorted()
  assert.equal(expectedNext.length, 25)
  assert.deepEqual(
    contracts.filter(({ next_selectable }) => next_selectable).map(({ name }) => name),
    expectedNext,
  )
  assert.deepEqual(
    contracts.filter(({ resultable }) => resultable).map(({ name }) => name),
    ['lsp_request', 'mcp_tool_call', 'shell'],
  )
  assert.deepEqual(
    contracts.filter(({ interruptible }) => interruptible).map(({ name }) => name),
    ['wait'],
  )
  for (const item of contracts) {
    if (item.name === 'subagent') {
      assert.equal(item.execution, 'async')
      assert.equal(item.execution_parameter ?? null, null)
    } else if (item.name === 'shell') {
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
        'always',
        true,
      ],
    ],
    subagent: [['subagent_finished', 'subagent_terminal', 'final_result', 'async', 'always', true]],
  }
  assert.deepEqual(
    contracts.filter(({ advisories }) => advisories.length > 0).map(({ name }) => name),
    ['edit', 'shell', 'subagent', 'write', 'ws_open'],
  )
  assert.equal(contracts.flatMap(({ advisories }) => advisories).length, 9)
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

const codeModeDraft = join(toolsDirectory, 'drafts', 'code_mode.pkl')

function draftValue(expression: string): unknown {
  const rendered = execFileSync(
    getExePath(),
    ['eval', '-f', 'json', '-x', `output.renderer.renderValue(${expression})`, codeModeDraft],
    { encoding: 'utf8' },
  )
  return JSON.parse(rendered)
}

function assertMap(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value))
}

void test('Code Mode declares stored output, not a selector that would rerun the script', () => {
  const outer = draftValue('output.value')
  assert.ok(isContract(outer))
  assert.equal(outer.name, 'code_mode')
  assert.equal(outer.resultable, true)
  assert.equal(outer.next_selectable, false)
  assert.deepEqual(Object.keys(outer.parameters).toSorted(), ['code', 'timeout'])
  assert.equal(byName.has(outer.name), false)
})

void test('only stored result reads keep paging; ordinary JS methods keep business arguments', () => {
  const signatures = draftValue('methods')
  assertMap(signatures)
  const excluded = new Set([
    'read',
    'write',
    'edit',
    'delete',
    'get_default_target',
    'glob',
    'grep',
    'set_default_target',
  ])
  for (const kind of ALL_TARGETS) {
    const methods: unknown = signatures[kind]
    assertMap(methods)
    assert.equal(Object.hasOwn(methods, 'get_default_target'), false, kind)
    const expected = contracts.filter(
      ({ name, parameters }) => !excluded.has(name) && parameters.target?.kinds?.includes(kind),
    )
    assert.deepEqual(
      Object.keys(methods).toSorted(),
      expected.map(({ name }) => name),
      kind,
    )
    for (const direct of expected) {
      const method: unknown = methods[direct.name]
      assertMap(method)
      const { target: _, ...properties } = direct.parameters
      if (direct.name !== 'result_read') delete properties.selector
      assert.equal(method.additionalProperties, false)
      assert.deepEqual(method.properties, properties, `${kind}.${direct.name}`)
      assert.deepEqual(
        method.required,
        direct.required.filter((key) => key !== 'target'),
      )
    }
  }
})

void test('target.fs exposes file data without display selectors or global tree operations', () => {
  const signatures = draftValue('fs')
  assertMap(signatures)
  for (const kind of ALL_TARGETS) {
    const fsMethods: unknown = signatures[kind]
    assertMap(fsMethods)
    const inputs: Record<string, string[]> = {
      readFile: ['path'],
      readdir: ['path'],
      rm: ['path'],
      writeFile: ['path', 'content'],
    }
    if (kind !== 'global') {
      inputs.glob = ['path', 'pattern']
      inputs.grep = ['path', 'pattern']
    }
    assert.deepEqual(Object.keys(fsMethods).toSorted(), Object.keys(inputs).toSorted())
    for (const [name, required] of Object.entries(inputs)) {
      const method: unknown = fsMethods[name]
      assertMap(method)
      assertMap(method.properties)
      const fields = [...required]
      if (name === 'rm' && kind !== 'global') fields.push('recursive')
      if (name === 'grep') fields.push('mode')
      assert.equal(method.additionalProperties, false)
      assert.deepEqual(
        Object.keys(method.properties).toSorted(),
        fields.toSorted(),
        `${kind}.fs.${name}`,
      )
      assert.deepEqual(method.required, required)
    }
  }
})

void test('all LSP tools are workspace-only and require a bounded second timeout', () => {
  const lspTools = contracts.filter(({ name }) => name.startsWith('lsp_'))
  assert.equal(lspTools.length, 15)
  for (const item of lspTools) {
    assert.deepEqual(item.parameters.target?.kinds, ['workspace'], item.name)
    assert.ok(item.required.includes('timeout'), `${item.name}: timeout must be required`)
    const timeout = item.parameters.timeout
    assert.ok(timeout, item.name)
    assert.equal(timeout.type, 'integer', item.name)
    assert.equal(timeout.minimum, 5, item.name)
    assert.equal(timeout.maximum, 300, item.name)
  }
  for (const name of ['mcp_reload', 'mcp_tool_call', 'shell', 'ws_close']) {
    const item = getContract(name)
    assert.ok(item.required.includes('timeout'), `${name}: timeout must be required`)
    const timeout = item.parameters.timeout
    assert.ok(timeout, name)
    assert.equal(timeout.type, 'integer', name)
    assert.equal(timeout.minimum, 1, name)
    assert.equal(timeout.maximum ?? null, null, name)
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
