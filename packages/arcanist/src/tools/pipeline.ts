import { isSigilError } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isJson, isRecord } from '#arcanist/domain/json'
import { formatTarget } from '#arcanist/domain/target'
import { isMemoryAdapter } from '#arcanist/memory/visibility'
import { adviceFor } from '#arcanist/tools/advisory'
import { resultHistory } from '#arcanist/tools/history'

import type {
  ContractParameters,
  ContractSchema,
  TargetKinds,
  ToolContract,
} from '#arcanist/contracts/types'
import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget, Target } from '#arcanist/domain/target'
import type { Advisory } from '#arcanist/tools/advisory'
import type { Execution } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

/** The argument record one operation receives, after schema validation. */
export type ValidatedArgs = Readonly<Record<string, Json>>

/** The context one operation runs on: the call's ports plus its resolved target. */
export interface OperationContext extends ToolContext {
  /** Undefined only for target-free listings such as `node_ls` and an unfiltered `ws_ls`. */
  readonly target: ResolvedTarget | undefined
}

/** One tool's executor; the registry binds it to a contract by adapter name. */
export type Operation = (args: ValidatedArgs, ctx: OperationContext) => Promise<Produced>

/**
 * Resolve the target one call addresses, including the caller's default.
 *
 * Required, not optional: target-free listings resolve to `undefined`; every
 * other operation selects its explicit target or the caller's default.
 */
export interface ResolveTargetStage {
  (
    contract: ToolContract,
    args: ValidatedArgs,
    ctx: ToolContext,
  ): Target | undefined | Promise<Target | undefined>
}

/**
 * Decide whether the caller may address that target.
 *
 * Required and ordered after resolution, before the operation: a call that may
 * not run never reaches the ports.
 */
export interface AuthorizeTargetStage {
  (
    contract: ToolContract,
    args: ValidatedArgs,
    ctx: ToolContext,
    target: Target | undefined,
  ): ResolvedTarget | undefined | Promise<ResolvedTarget | undefined>
}

/** Single-target stages and admission for contracts with an explicit target set. */
export interface ContractStages {
  readonly resolveTarget: ResolveTargetStage
  readonly authorizeTarget: AuthorizeTargetStage
  readonly authorizeTargets?: (
    declaration: TargetKinds,
    args: ValidatedArgs,
    ctx: ToolContext,
  ) => readonly ResolvedTarget[]
}

export function targetList(contract: ToolContract): TargetKinds | undefined {
  return contract.targetKinds.find(
    ({ path }) => path.length === 2 && path[0] === 'targets' && path[1] === '[]',
  )
}

/** The object member of the contract schema union that carries required names. */
type ObjectContract = Extract<ContractSchema, { readonly type: 'object' }>

function received(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function field(path: string, name: string): string {
  return path === '' ? name : `${path}.${name}`
}

function invalid(at: string, problem: string, extra: Readonly<Record<string, Json>> = {}): never {
  throw new CoreError(
    'bad_frame',
    `invalid arguments: ${at === '' ? 'arguments' : at} ${problem}${typeof extra.minimum === 'number' ? `; example: ${at}=${extra.minimum}` : ''}`,
    {
      reason: 'invalid_arguments',
      field: at,
      problem,
      ...extra,
    },
  )
}

/**
 * Validate one value against the contract's schema subset.
 *
 * The rules are the subset and nothing more: required properties must be
 * present, a closed object rejects names it does not declare, an array checks
 * each item, a string checks its enum, and a safe integer checks its bounds.
 * Nothing is coerced, only absent fields may receive declared defaults, and
 * values are copied into a fresh record through their property names — a
 * `__proto__` argument is data, never a prototype.
 */
function validateNode(schema: ContractSchema, value: unknown, path: string): Json {
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') {
        return invalid(path, 'type', { expected: 'string', received: received(value) })
      }
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        return invalid(path, 'enum', { allowed: [...schema.enum], received: value })
      }
      return value
    }
    case 'integer': {
      if (typeof value !== 'number') {
        return invalid(path, 'type', {
          expected: 'integer',
          received: received(value),
          ...(schema.minimum === undefined ? {} : { minimum: schema.minimum }),
        })
      }
      if (!Number.isSafeInteger(value)) {
        return invalid(path, 'unsafe_integer', {
          expected: 'safe integer',
          received: received(value),
          ...(schema.minimum === undefined ? {} : { minimum: schema.minimum }),
        })
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return invalid(path, 'minimum', { minimum: schema.minimum, received: value })
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return invalid(path, 'maximum', {
          ...(schema.minimum === undefined ? {} : { minimum: schema.minimum }),
          maximum: schema.maximum,
          received: value,
        })
      }
      return value
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        return invalid(path, 'type', { expected: 'boolean', received: received(value) })
      }
      return value
    }
    case 'array': {
      if (!Array.isArray(value)) {
        return invalid(path, 'type', { expected: 'array', received: received(value) })
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        return invalid(path, 'min_items', { minItems: schema.minItems, received: value.length })
      }
      return value.map((item, index) => validateNode(schema.items, item, `${path}[${index}]`))
    }
    case 'object':
      return validateObject(schema, value, path)
    default:
      return invalid(path, 'schema', { expected: 'known schema type' })
  }
}

function validateObject(
  schema: ObjectContract,
  value: unknown,
  path: string,
): Readonly<Record<string, Json>> {
  if (!isRecord(value)) {
    return invalid(path, 'type', { expected: 'object', received: received(value) })
  }
  const prototype: object | null = Reflect.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid(path, 'type', { expected: 'object', received: 'non-plain object' })
  }
  const entries: [string, Json][] = []
  for (const name of Object.keys(schema.properties)) {
    const at = field(path, name)
    const child = schema.properties[name]
    if (Object.hasOwn(value, name)) {
      entries.push([name, validateNode(child, value[name], at)])
    } else if (schema.required.includes(name)) {
      invalid(at, 'missing', { expected: 'required property' })
    } else if (child.type === 'integer' && child.default !== undefined) {
      entries.push([name, child.default])
    }
  }
  const unknown = Object.keys(value).filter((name) => !Object.hasOwn(schema.properties, name))
  if (schema.additionalProperties) {
    for (const name of unknown) {
      const additional = value[name]
      if (!isJson(additional)) {
        invalid(field(path, name), 'type', {
          expected: 'JSON value',
          received: received(additional),
        })
      }
      entries.push([name, additional])
    }
  } else {
    const allowed = Object.keys(schema.properties)
    for (const name of unknown) invalid(field(path, name), 'unknown_property', { allowed })
  }
  return Object.fromEntries(entries)
}

/**
 * Check a call's raw arguments against its contract.
 *
 * @param schema - the contract's closed argument object.
 * @param raw - what the caller passed, before any defaulting.
 * @returns the validated record an operation receives.
 */
export function validateArguments(schema: ContractParameters, raw: unknown): ValidatedArgs {
  return validateObject(schema, raw, '')
}

/** The advisory kinds a contract declares for synchronous delivery. */
function syncKinds(contract: ToolContract): ReadonlySet<string> {
  return new Set(
    contract.advisories
      .filter((advisory) => advisory.delivery === 'sync')
      .map((advisory) => advisory.kind),
  )
}

/**
 * A contract's selection flags must agree with the value the operation produced.
 *
 * `resultable` and `next_selectable` are mutually exclusive declarations (P2
 * checks that), so a value carrying both top-level fields, or one whose field the
 * contract never declared, is a composition defect rather than something the
 * model can repair. It throws: the adapter boundary already treats an ordinary
 * `Error` as a programmer fault, and silently dropping the field would hide a
 * contract that no longer describes what its operation returns.
 */
function assertSelection(contract: ToolContract, value: Json): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const resultId = Object.hasOwn(value, 'result_id')
  const nextSelector = Object.hasOwn(value, 'next_selector')
  if (!resultId && !nextSelector) return
  if (resultId && nextSelector) {
    throw new Error(`contract ${contract.name}: result_id and next_selector are exclusive`)
  }
  if (resultId && !contract.resultable) {
    throw new Error(`contract ${contract.name}: produced result_id but is not resultable`)
  }
  if (nextSelector && !contract.nextSelectable) {
    throw new Error(`contract ${contract.name}: produced next_selector but is not next_selectable`)
  }
}

/**
 * Keep only the suggestions the contract declares as synchronous.
 *
 * The declaration is the authority for what a call produces: it cannot invent an
 * advisory family, and an async kind must never ride a successful result. Order
 * is the producer's.
 *
 * A failed result is exempt, because the suggestion there is the pipeline's own
 * repair: it was derived from the failure code's advice table so the model can act
 * on the failure, and dropping it would leave only text.
 */
function projectOutcome(contract: ToolContract, produced: Produced): Produced {
  if (produced.execution?.stored !== undefined && !contract.resultable) {
    throw new Error(`contract ${contract.name}: stored a result but is not resultable`)
  }
  // Application data from MCP and user programs cannot create continuations.
  if (contract.adapter !== 'mcp.tool_call' && contract.adapter !== 'code_mode.run') {
    assertSelection(contract, produced.value)
  }
  const declared = syncKinds(contract)
  const given = produced.advisories ?? []
  const advisories: readonly Advisory[] =
    produced.isError === true ? given : given.filter((advisory) => declared.has(advisory.kind))
  const history = resultHistory(produced)
  return {
    value: produced.value,
    ...(produced.program === undefined ? {} : { program: produced.program }),
    ...(produced.programReceipt === undefined ? {} : { programReceipt: produced.programReceipt }),
    ...(produced.execution === undefined ? {} : { execution: produced.execution }),
    ...(history === undefined ? {} : { history }),
    ...(produced.text === undefined ? {} : { text: produced.text }),
    ...(produced.parts === undefined ? {} : { parts: produced.parts }),
    ...(produced.isError === undefined ? {} : { isError: produced.isError }),
    ...(advisories.length === 0 ? {} : { advisories }),
  }
}

/**
 * One `CoreError` as the neutral failed outcome; both paths share the projector.
 *
 * The repair sentence rides as advice — as the same object, with the same
 * structured fields — so a caller never has to parse the text to act on it. The
 * body spells out `data` only when the code owns no advice at all, mirroring the
 * wording the adapter boundary gives a thrown `CoreError`.
 */
function failureProduced(error: CoreError): Produced {
  const advice = adviceFor(error)
  const detail =
    advice !== undefined || error.data === undefined ? '' : ` (${JSON.stringify(error.data)})`
  return {
    value: {
      code: error.code,
      message: error.message,
      ...(error.data === undefined ? {} : { data: error.data }),
    },
    text: `${error.code}: ${error.message}${detail}`,
    ...(advice === undefined ? {} : { advisories: [advice] }),
    isError: true,
  }
}

const recoveryNotes = {
  not_dispatched: 'The request was not dispatched.',
  unknown: 'Completion is unknown. Inspect the original target before repeating this operation.',
  in_progress: 'The reload was accepted. Inspect its status rather than restarting it.',
  read_only: 'The operation ran. Recover only the result; do not repeat the operation.',
} as const

function recoveryFor(adapter: string, error: unknown, failure: CoreError): Execution['recovery'] {
  if (isSigilError(error) && error.delivery === 'unsent') return 'not_dispatched'
  if (isSigilError(error) && error.delivery === 'sent') return 'unknown'
  const data = isRecord(failure.data) ? failure.data : undefined
  if (failure.code === 'gone' && data?.reason === 'result_unavailable') {
    if (
      (adapter === 'mcp.tool_call' || adapter === 'shell.run') &&
      data.execution_completed === true
    )
      return 'read_only'
    if (adapter === 'mcp.tool_call' && error instanceof CoreError) return 'not_dispatched'
  }
  if (
    failure.code === 'timeout' &&
    adapter === 'target.reload' &&
    (data?.reason === 'reload_in_progress' || data?.reason === 'mcp_reload_in_progress')
  )
    return 'in_progress'
  if (failure.code === 'timeout' || failure.code === 'cancelled') {
    return data?.dispatched === false && error instanceof CoreError ? 'not_dispatched' : 'unknown'
  }
  return undefined
}

/** Expected local and node wire failures share one neutral outcome; defects do not. */
function codedFailure(error: unknown): CoreError | undefined {
  if (error instanceof CoreError) return error
  if (!isSigilError(error)) return undefined
  const data = error.data
  if (data !== undefined && !isJson(data)) return undefined
  return new CoreError(error.code, error.message, data)
}

/**
 * Run one contract call through the one fixed pipeline.
 *
 * The order is the contract: validate the arguments, resolve the target,
 * authorize it, run the operation, then project the neutral outcome for success
 * and failure alike. A `CoreError` never crosses this boundary as a throw — the
 * model gets a structured failed result carrying the code, the data and the
 * repair advice the code owns. Anything else is a defect and keeps unwinding.
 *
 * @param contract - the declaration the call is running under.
 * @param operation - the adapter selected by `contract.adapter`.
 * @param rawArgs - the caller's arguments, validated before anything else runs.
 * @param ctx - the call's context; the operation also receives the target here.
 * @param stages - the required target resolution and authorization stages.
 * @returns what the adapter projects into the model-facing outcome.
 */
export async function executeContract(
  contract: ToolContract,
  operation: Operation,
  rawArgs: unknown,
  ctx: ToolContext,
  stages: ContractStages,
): Promise<Produced> {
  let args: ValidatedArgs | undefined
  let resolved: ResolvedTarget | undefined
  try {
    args = validateArguments(contract.parameters, rawArgs)
    const declaration = isMemoryAdapter(contract.adapter) ? targetList(contract) : undefined
    let targets: readonly ResolvedTarget[] | undefined
    if (declaration !== undefined) {
      if (stages.authorizeTargets === undefined) throw new Error('missing target-set admission')
      targets = stages.authorizeTargets(declaration, args, ctx)
      resolved = targets[0]
    } else {
      const selected = stages.resolveTarget(contract, args, ctx)
      const target = selected instanceof Promise ? await selected : selected
      const permission = stages.authorizeTarget(contract, args, ctx, target)
      resolved = permission instanceof Promise ? await permission : permission
    }
    const validated = args
    const run = () => operation(validated, { ...ctx, target: resolved })
    const outcome =
      ctx.dispatch === undefined
        ? await run()
        : await ctx.dispatch.run(resolved, contract.adapter, args, run, targets)
    ctx.dispatch?.checkDelivery()
    return projectOutcome(contract, outcome)
  } catch (error) {
    const failure = codedFailure(error)
    if (failure === undefined) throw error
    const produced = failureProduced(failure)
    // An authorized dispatch has an address, not necessarily a confirmed arrival.
    // Never take identity or a continuation from remote error data.
    if (resolved === undefined) return projectOutcome(contract, produced)
    const recovery = recoveryFor(contract.adapter, error, failure)
    if (!contract.resultable && recovery === undefined) return projectOutcome(contract, produced)
    const target = formatTarget(resolved)
    const method =
      contract.adapter === 'lsp.request' && typeof args?.query === 'string' ? args.query : undefined
    const execution: Execution = {
      target,
      ...(recovery === undefined ? {} : { recovery }),
      ...(typeof args?.server === 'string' ? { server: args.server } : {}),
      ...(typeof args?.tool === 'string' ? { tool: args.tool } : {}),
      ...(method === undefined ? {} : { method }),
    }
    return projectOutcome(contract, {
      ...produced,
      execution,
      ...(recovery === undefined ? {} : { text: `${produced.text}\n${recoveryNotes[recovery]}` }),
    })
  }
}
