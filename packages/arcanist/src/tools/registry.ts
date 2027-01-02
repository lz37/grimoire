import { CONTRACTS, withSourceDelete } from '#arcanist/contracts/catalog'
import { isMemoryAdapter } from '#arcanist/memory/visibility'
import { executeContract } from '#arcanist/tools/pipeline'

import type { ContractSchema, ToolContract } from '#arcanist/contracts/types'
import type { MemoryPort } from '#arcanist/ports/memory'
import type { ContractStages, Operation } from '#arcanist/tools/pipeline'
import type { ToolSpec } from '#arcanist/tools/spec'

export type { Operation, OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'

/** Every operation, keyed by the Pkl adapter name that selects it. */
export type OperationTable = Readonly<Record<string, Operation>>

/**
 * Collect operations from name/operation entries, rejecting a duplicate name.
 *
 * An object literal cannot express a duplicate key, so the registration input is
 * the place that check can be real: the constructor refuses the second entry and
 * a caller never reaches the pipeline with one adapter bound twice.
 *
 * @param entries - adapter name and its operation, in registration order.
 * @returns the registry the composition root validates against.
 */
export function defineOperations(
  entries: ReadonlyArray<readonly [string, Operation]>,
): OperationTable {
  const seen = new Set<string>()
  const collected: [string, Operation][] = []
  for (const [adapter, operation] of entries) {
    if (seen.has(adapter)) throw new Error(`duplicate operation registration: ${adapter}`)
    seen.add(adapter)
    collected.push([adapter, operation])
  }
  return Object.fromEntries(collected)
}

/**
 * Require exactly one operation per contract adapter and nothing else.
 *
 * Both halves fail before any tool runs: an adapter with no operation would
 * break on its first call, and an operation no contract selects is dead
 * registration. The message lists both sorted so a drifted catalog reads as one
 * startup failure rather than a call-time surprise.
 *
 * @param contracts - the catalog the tools will be composed from.
 * @param operations - the registry the composition root was given.
 */
export function assertExactAdapters(
  contracts: readonly ToolContract[],
  operations: OperationTable,
): void {
  const expected = new Set(contracts.map((contract) => contract.adapter))
  const registered = new Set(Object.keys(operations))
  const missing = [...expected].filter((adapter) => !registered.has(adapter)).toSorted()
  const extra = [...registered].filter((adapter) => !expected.has(adapter)).toSorted()
  if (missing.length === 0 && extra.length === 0) return
  const halves: string[] = []
  if (missing.length > 0) halves.push(`missing adapters: ${missing.join(', ')}`)
  if (extra.length > 0) halves.push(`extra adapters: ${extra.join(', ')}`)
  throw new Error(`tool contract adapters do not match operations (${halves.join('; ')})`)
}

/**
 * A declared `required` name must exist in the same object's properties.
 *
 * P2 already rejects this while normalizing, but the composition root does not
 * trust its input: an unvalidated contract must fail at startup rather than
 * produce an argument record validation can never satisfy.
 */
function assertRequiredNames(schema: ContractSchema, where: string): void {
  if (schema.type === 'object') {
    for (const name of schema.required) {
      if (!Object.hasOwn(schema.properties, name)) {
        throw new Error(`tool contract ${where}: required "${name}" is not a property`)
      }
    }
    for (const [name, child] of Object.entries(schema.properties)) {
      assertRequiredNames(child, `${where}.${name}`)
    }
    return
  }
  if (schema.type === 'array') assertRequiredNames(schema.items, `${where}[]`)
}

/**
 * Compose the contract catalog into tool specs; this is the composition root.
 *
 * One operation must exist for each adapter before any spec is built, and the
 * returned spec carries the declaration so the adapter can read advisory
 * eligibility and the pipeline can enforce the parts of the contract the model
 * schema cannot express.
 *
 * @param contracts - the Pkl catalog, in registration order.
 * @param stages - the required target resolution and authorization stages.
 * @param operations - one adapter per contract, and nothing else.
 * @returns one registered spec per contract, ready for the adapter.
 */
export function createContractTools(
  contracts: readonly ToolContract[],
  stages: ContractStages,
  operations: OperationTable,
): readonly ToolSpec[] {
  for (const contract of contracts) assertRequiredNames(contract.parameters, contract.name)
  assertExactAdapters(contracts, operations)
  return contracts.map((contract) => toolSpec(contract, stages, operations[contract.adapter]))
}

function toolSpec(contract: ToolContract, stages: ContractStages, operation: Operation): ToolSpec {
  return {
    name: contract.name,
    description: contract.description,
    parameters: contract.parameters,
    contract,
    execute: (args, ctx) => executeContract(contract, operation, args, ctx, stages),
  }
}

const CORE_CONTRACTS = CONTRACTS.filter(({ adapter }) => !adapter.startsWith('subagent.'))

/** Compose the effective surface once for this runtime, not for the process. */
export function createRuntimeTools(
  stages: ContractStages,
  operations: OperationTable,
  memory: MemoryPort | undefined,
): readonly ToolSpec[] {
  assertExactAdapters(CORE_CONTRACTS, operations)
  const sourceDelete = memory?.capabilities?.sourceDelete === true
  const specs: ToolSpec[] = []
  for (const declaration of CORE_CONTRACTS) {
    let contract = declaration
    if (isMemoryAdapter(contract.adapter)) {
      if (memory === undefined) continue
      if (sourceDelete) contract = withSourceDelete(contract)
    }
    specs.push(toolSpec(contract, stages, operations[contract.adapter]))
  }
  return specs
}
