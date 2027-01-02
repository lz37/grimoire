import type {
  AdvisoryCarry,
  AdvisoryDelivery,
  AdvisoryOccurrence,
  CompiledCatalog,
  ContractParameters,
  ContractSchema,
  ExecutionMode,
  SelectorProfile,
  SelectorProfileName,
  TargetKind,
  TargetKinds,
  ToolAdvisory,
  ToolContract,
} from './types.js'

type SchemaType = 'string' | 'integer' | 'boolean' | 'object' | 'array'

const SCHEMA_TYPES: Record<SchemaType, true> = {
  string: true,
  integer: true,
  boolean: true,
  object: true,
  array: true,
}

const EXECUTIONS: Record<ExecutionMode, true> = {
  sync: true,
  async: true,
  by_parameter: true,
}

const DELIVERIES: Record<AdvisoryDelivery, true> = { sync: true, async: true }

const OCCURRENCES: Record<AdvisoryOccurrence, true> = {
  always: true,
  conditional: true,
}

const CARRIES: Record<AdvisoryCarry, true> = {
  result_id: true,
  final_result: true,
  lsp_config: true,
  lsp_diagnostics: true,
  retry_matches: true,
  mcp_server_statuses: true,
}

const TARGET_KINDS: Record<TargetKind, true> = {
  global: true,
  node: true,
  workspace: true,
}

const SELECTOR_PROFILES: Record<SelectorProfileName, true> = {
  logical: true,
  image: true,
}

const TOOL_KEYS = [
  'name',
  'description',
  'adapter',
  'execution',
  'execution_parameter',
  'interruptible',
  'parameters',
  'required',
  'resultable',
  'next_selectable',
  'advisories',
] as const

const ADVISORY_KEYS = [
  'kind',
  'delivery',
  'occurrence',
  'trigger',
  'condition',
  'carries',
  'wake_idle',
] as const

type PlainRecord = Record<string, unknown>

interface SchemaMetadata {
  readonly targetKinds: TargetKinds[]
  readonly selectorProfiles: SelectorProfile[]
}

function fail(where: string, message: string): never {
  throw new Error(`tool contract ${where}: ${message}`)
}

function isPlainRecord(value: unknown): value is PlainRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: object | null = Reflect.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function expectRecord(value: unknown, where: string): PlainRecord {
  if (!isPlainRecord(value)) fail(where, 'expected a plain object')
  return value
}

function expectMap(value: unknown, where: string): Map<unknown, unknown> {
  if (!(value instanceof Map)) fail(where, 'expected a Pkl mapping')
  return value
}

function expectArray(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(where, 'expected a Pkl listing')
  return value
}

function expectString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(where, 'expected a non-empty string')
  }
  return value
}

function expectBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') fail(where, 'expected a boolean')
  return value
}

function expectInteger(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail(where, 'expected a safe integer')
  }
  return value
}

function expectKeys(
  value: PlainRecord,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${where}.${key}`, 'unknown field')
  }
  for (const key of required) {
    if (!(key in value)) fail(`${where}.${key}`, 'missing field')
  }
}

/** Narrows one decoded string to the closed vocabulary of a contract field. */
function member<T extends string>(
  value: unknown,
  allowed: Readonly<Record<T, true>>,
  where: string,
): T {
  const text = expectString(value, where)
  const match = Object.keys(allowed).find((key): key is T => key === text)
  if (match === undefined) fail(where, `unknown value "${text}"`)
  return match
}

function members<T extends string>(
  value: unknown,
  allowed: Readonly<Record<T, true>>,
  where: string,
): T[] {
  const seen = new Set<string>()
  return expectArray(value, where).map((item, index) => {
    const at = `${where}[${index}]`
    const matched = member(item, allowed, at)
    if (seen.has(matched)) fail(at, `duplicate value "${matched}"`)
    seen.add(matched)
    return matched
  })
}

function uniqueStrings(value: unknown, where: string): string[] {
  const seen = new Set<string>()
  return expectArray(value, where).map((item, index) => {
    const at = `${where}[${index}]`
    const text = expectString(item, at)
    if (seen.has(text)) fail(at, `duplicate value "${text}"`)
    seen.add(text)
    return text
  })
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') fail(where, 'expected a string or null')
  return value
}

function normalizeParameter(
  value: unknown,
  where: string,
  path: readonly string[],
  metadata: SchemaMetadata,
): ContractSchema {
  const raw = expectRecord(value, where)
  const type = member(raw.type, SCHEMA_TYPES, `${where}.type`)
  const description = optionalString(raw.description, `${where}.description`)
  const described = description === undefined ? {} : { description }

  switch (type) {
    case 'string': {
      expectKeys(
        raw,
        ['type', 'description', 'enum', 'kinds'],
        ['type', 'description', 'enum'],
        where,
      )
      if (raw.kinds !== null && raw.kinds !== undefined) {
        const kinds = members(raw.kinds, TARGET_KINDS, `${where}.kinds`)
        if (kinds.length === 0) fail(`${where}.kinds`, 'target kinds must not be empty')
        metadata.targetKinds.push({ path, kinds })
      }
      const values =
        raw.enum === null || raw.enum === undefined
          ? undefined
          : uniqueStrings(raw.enum, `${where}.enum`)
      return { type: 'string', ...described, ...(values === undefined ? {} : { enum: values }) }
    }
    case 'integer': {
      expectKeys(
        raw,
        ['type', 'description', 'minimum', 'maximum', 'default'],
        ['type', 'description', 'minimum', 'maximum'],
        where,
      )
      const minimum =
        raw.minimum === null || raw.minimum === undefined
          ? undefined
          : expectInteger(raw.minimum, `${where}.minimum`)
      const maximum =
        raw.maximum === null || raw.maximum === undefined
          ? undefined
          : expectInteger(raw.maximum, `${where}.maximum`)
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        fail(where, 'minimum is greater than maximum')
      }
      const defaultValue =
        raw.default === null || raw.default === undefined
          ? undefined
          : expectInteger(raw.default, `${where}.default`)
      if (defaultValue !== undefined && minimum !== undefined && defaultValue < minimum) {
        fail(`${where}.default`, 'default is below minimum')
      }
      if (defaultValue !== undefined && maximum !== undefined && defaultValue > maximum) {
        fail(`${where}.default`, 'default is above maximum')
      }
      return {
        type: 'integer',
        ...described,
        ...(minimum === undefined ? {} : { minimum }),
        ...(maximum === undefined ? {} : { maximum }),
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
      }
    }
    case 'boolean': {
      expectKeys(raw, ['type', 'description'], ['type', 'description'], where)
      return { type: 'boolean', ...described }
    }
    case 'object': {
      expectKeys(
        raw,
        ['type', 'description', 'additionalProperties', 'properties', 'required'],
        ['type', 'description', 'additionalProperties', 'properties', 'required'],
        where,
      )
      const additionalProperties = expectBoolean(
        raw.additionalProperties,
        `${where}.additionalProperties`,
      )
      const properties = normalizeProperties(raw.properties, `${where}.properties`, path, metadata)
      const required = normalizeRequired(raw.required, `${where}.required`, Object.keys(properties))
      return { type: 'object', additionalProperties, properties, required, ...described }
    }
    case 'array': {
      expectKeys(
        raw,
        ['type', 'description', 'items', 'profile', 'minItems'],
        ['type', 'description', 'items'],
        where,
      )
      const items = normalizeParameter(raw.items, `${where}.items`, [...path, '[]'], metadata)
      const minItems =
        raw.minItems === null || raw.minItems === undefined
          ? undefined
          : expectInteger(raw.minItems, `${where}.minItems`)
      if (minItems !== undefined && minItems < 0) {
        fail(`${where}.minItems`, 'array minimum must not be negative')
      }
      if (raw.profile !== null && raw.profile !== undefined) {
        metadata.selectorProfiles.push({
          path,
          profile: member(raw.profile, SELECTOR_PROFILES, `${where}.profile`),
        })
      }
      return {
        type: 'array',
        items,
        ...described,
        ...(minItems === undefined ? {} : { minItems }),
      }
    }
    default:
      return fail(where, 'unknown parameter type')
  }
}

function normalizeProperties(
  value: unknown,
  where: string,
  path: readonly string[],
  metadata: SchemaMetadata,
): Record<string, ContractSchema> {
  if (value === null || value === undefined) return {}
  const entries: [string, ContractSchema][] = []
  for (const [key, parameter] of expectMap(value, where)) {
    const name = expectString(key, `${where} key`)
    entries.push([
      name,
      normalizeParameter(parameter, `${where}.${name}`, [...path, name], metadata),
    ])
  }
  // `Object.fromEntries` defines own properties, so a parameter named
  // `__proto__` stays data instead of rewriting the object's prototype.
  return Object.fromEntries(entries)
}

function normalizeRequired(
  value: unknown,
  where: string,
  propertyNames: readonly string[],
): string[] {
  const required = uniqueStrings(value, where)
  for (const name of required) {
    if (!propertyNames.includes(name)) fail(where, `required name "${name}" is not a property`)
  }
  return required
}

function normalizeAdvisories(value: unknown, where: string): ToolAdvisory[] {
  const items = expectArray(value, where)
  const kinds = new Set<string>()
  const advisories = items.map((item, index) => {
    const at = `${where}[${index}]`
    const raw = expectRecord(item, at)
    expectKeys(raw, ADVISORY_KEYS, ADVISORY_KEYS, at)
    const kind = expectString(raw.kind, `${at}.kind`)
    if (kinds.has(kind)) fail(`${at}.kind`, `duplicate advisory kind "${kind}"`)
    kinds.add(kind)
    const delivery = member(raw.delivery, DELIVERIES, `${at}.delivery`)
    const wakeIdle = expectBoolean(raw.wake_idle, `${at}.wake_idle`)
    if (delivery === 'sync' && wakeIdle) {
      fail(`${at}.wake_idle`, 'a sync advisory cannot wake an idle Agent')
    }
    return {
      kind,
      delivery,
      occurrence: member(raw.occurrence, OCCURRENCES, `${at}.occurrence`),
      trigger: expectString(raw.trigger, `${at}.trigger`),
      condition: expectString(raw.condition, `${at}.condition`),
      carries: member(raw.carries, CARRIES, `${at}.carries`),
      wakeIdle,
    }
  })
  return advisories
}

function normalizeExecution(
  executionValue: unknown,
  parameterValue: unknown,
  parameters: ContractParameters,
  interruptible: boolean,
  where: string,
): { execution: ExecutionMode; executionParameter: string | null } {
  const execution = member(executionValue, EXECUTIONS, `${where}.execution`)
  if (parameterValue !== null && parameterValue !== undefined) {
    const named = expectString(parameterValue, `${where}.execution_parameter`)
    if (execution !== 'by_parameter') {
      fail(`${where}.execution_parameter`, `execution "${execution}" cannot name a parameter`)
    }
    const parameter: ContractSchema | undefined = parameters.properties[named]
    if (parameter?.type !== 'boolean') {
      fail(`${where}.execution_parameter`, `parameter "${named}" must be boolean`)
    }
    if (interruptible) {
      fail(`${where}.interruptible`, 'a parameterized execution cannot be interruptible')
    }
    return { execution, executionParameter: named }
  }
  if (execution === 'by_parameter') {
    fail(`${where}.execution_parameter`, 'by_parameter must name a boolean parameter')
  }
  if (interruptible && execution !== 'sync') {
    fail(`${where}.interruptible`, `execution "${execution}" cannot be interruptible`)
  }
  return { execution, executionParameter: null }
}

function normalizeSourceDelete(
  value: unknown,
  contract: ToolContract,
  source: string,
): ToolContract {
  const where = `${source}.source_delete`
  const raw = expectRecord(value, where)
  const keys = ['description', 'parameters', 'required']
  expectKeys(raw, keys, keys, where)
  const metadata: SchemaMetadata = {
    targetKinds: [...contract.targetKinds],
    selectorProfiles: [...contract.selectorProfiles],
  }
  const properties = normalizeProperties(raw.parameters, `${where}.parameters`, [], metadata)
  const names = Object.keys(properties)
  for (const name of names) {
    if (Object.hasOwn(contract.parameters.properties, name)) {
      fail(`${where}.parameters.${name}`, 'already declared in base parameters')
    }
  }
  const required = normalizeRequired(raw.required, `${where}.required`, names)
  return {
    ...contract,
    ...metadata,
    description: expectString(raw.description, `${where}.description`),
    parameters: {
      ...contract.parameters,
      properties: { ...contract.parameters.properties, ...properties },
      required: [...contract.parameters.required, ...required],
    },
  }
}

function normalizeTool(
  value: unknown,
  source: string,
): { readonly contract: ToolContract; readonly sourceDelete?: ToolContract } {
  const raw = expectRecord(value, source)
  expectKeys(raw, [...TOOL_KEYS, 'source_delete'], TOOL_KEYS, source)

  const metadata: SchemaMetadata = { targetKinds: [], selectorProfiles: [] }
  const properties = normalizeProperties(raw.parameters, `${source}.parameters`, [], metadata)
  const required = normalizeRequired(raw.required, `${source}.required`, Object.keys(properties))
  const parameters: ContractParameters = {
    type: 'object',
    additionalProperties: false,
    properties,
    required,
  }
  const interruptible = expectBoolean(raw.interruptible, `${source}.interruptible`)
  const resultable = expectBoolean(raw.resultable, `${source}.resultable`)
  const nextSelectable = expectBoolean(raw.next_selectable, `${source}.next_selectable`)
  if (resultable && nextSelectable) {
    fail(source, 'resultable and next_selectable are mutually exclusive')
  }
  const { execution, executionParameter } = normalizeExecution(
    raw.execution,
    raw.execution_parameter,
    parameters,
    interruptible,
    source,
  )

  const contract: ToolContract = {
    name: expectString(raw.name, `${source}.name`),
    description: expectString(raw.description, `${source}.description`),
    adapter: expectString(raw.adapter, `${source}.adapter`),
    execution,
    executionParameter,
    interruptible,
    resultable,
    nextSelectable,
    parameters,
    advisories: normalizeAdvisories(raw.advisories, `${source}.advisories`),
    targetKinds: metadata.targetKinds,
    selectorProfiles: metadata.selectorProfiles,
  }
  return raw.source_delete === null || raw.source_delete === undefined
    ? { contract }
    : { contract, sourceDelete: normalizeSourceDelete(raw.source_delete, contract, source) }
}

/**
 * Normalizes every evaluated module, failing the build before any tool runs.
 *
 * `sources` is already in file-name order; duplicate names and adapters are
 * rejected across the whole catalog rather than per module.
 */
export function normalizeTools(
  sources: readonly { readonly source: string; readonly value: unknown }[],
): CompiledCatalog {
  const contracts: ToolContract[] = []
  const sourceDelete: ToolContract[] = []
  const names = new Set<string>()
  const adapters = new Set<string>()
  for (const { source, value } of sources) {
    const normalized = normalizeTool(value, source)
    const { contract } = normalized
    const expectedName = source.endsWith('.pkl') ? source.slice(0, -'.pkl'.length) : source
    if (contract.name !== expectedName) {
      fail(source, `tool name "${contract.name}" must match its filename`)
    }
    if (names.has(contract.name)) fail(contract.name, 'duplicate tool name')
    names.add(contract.name)
    if (adapters.has(contract.adapter)) fail(contract.adapter, 'duplicate adapter')
    adapters.add(contract.adapter)
    contracts.push(contract)
    if (normalized.sourceDelete !== undefined) sourceDelete.push(normalized.sourceDelete)
  }
  return { contracts, sourceDelete }
}
