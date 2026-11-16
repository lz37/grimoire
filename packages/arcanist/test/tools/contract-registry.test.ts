import { describe, expect, it } from 'vitest'

import {
  assertExactAdapters,
  createContractTools,
  defineOperations,
} from '#arcanist/tools/registry'

import type { ContractParameters, ContractSchema, ToolContract } from '#arcanist/contracts/types'
import type { ContractStages, Operation } from '#arcanist/tools/pipeline'

const operation: Operation = async () => ({ value: {} })

const stages: ContractStages = {
  resolveTarget: () => ({ kind: 'global' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

const empty: ContractParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
}

function contract(
  name: string,
  adapter: string,
  overrides: Partial<ToolContract> = {},
): ToolContract {
  return {
    name,
    description: `${name} description`,
    adapter,
    execution: 'sync',
    executionParameter: null,
    interruptible: false,
    resultable: false,
    nextSelectable: false,
    parameters: empty,
    advisories: [],
    targetKinds: [],
    selectorProfiles: [],
    ...overrides,
  }
}

function parameters(
  properties: Readonly<Record<string, ContractSchema>>,
  required: readonly string[] = [],
): ContractParameters {
  return { type: 'object', additionalProperties: false, properties, required }
}

describe('defineOperations', () => {
  it('rejects the second registration of one adapter', () => {
    expect(() =>
      defineOperations([
        ['fs.read', operation],
        ['fs.write', operation],
        ['fs.read', operation],
      ]),
    ).toThrow('duplicate operation registration: fs.read')
  })

  it('keeps registration order', () => {
    const table = defineOperations([
      ['b.adapter', operation],
      ['a.adapter', operation],
    ])
    expect(Object.keys(table)).toEqual(['b.adapter', 'a.adapter'])
  })
})

describe('assertExactAdapters', () => {
  it('accepts one operation per contract adapter', () => {
    const contracts = [contract('read', 'fs.read'), contract('write', 'fs.write')]
    const operations = defineOperations([
      ['fs.write', operation],
      ['fs.read', operation],
    ])
    expect(() => assertExactAdapters(contracts, operations)).not.toThrow()
  })

  it('reports missing and extra adapters in one sorted error', () => {
    const contracts = [contract('a', 'yankee'), contract('b', 'zulu')]
    const operations = defineOperations([
      ['zulu', operation],
      ['bravo', operation],
      ['alpha', operation],
    ])

    expect(() => assertExactAdapters(contracts, operations)).toThrow(
      'tool contract adapters do not match operations (missing adapters: yankee; extra adapters: alpha, bravo)',
    )
  })
})

describe('createContractTools', () => {
  it('validates the registry before mapping any contract', () => {
    const contracts = [contract('read', 'fs.read')]
    const operations = defineOperations([
      ['fs.read', operation],
      ['fs.unused', operation],
    ])

    expect(() => createContractTools(contracts, stages, operations)).toThrow(
      'extra adapters: fs.unused',
    )
  })

  it('rejects a required name the object does not declare', () => {
    const bad = contract('read', 'fs.read', {
      parameters: parameters({ path: { type: 'string' } }, ['name']),
    })

    expect(() =>
      createContractTools([bad], stages, defineOperations([['fs.read', operation]])),
    ).toThrow('tool contract read: required "name" is not a property')
  })

  it('rejects a required name inside a nested object', () => {
    const bad = contract('read', 'fs.read', {
      parameters: parameters({
        limits: {
          type: 'object',
          additionalProperties: false,
          properties: { max_bytes: { type: 'integer' } },
          required: ['missing'],
        },
      }),
    })

    expect(() =>
      createContractTools([bad], stages, defineOperations([['fs.read', operation]])),
    ).toThrow('tool contract read.limits: required "missing" is not a property')
  })

  it('maps one contract onto one spec and keeps the declaration', () => {
    const contracts = [
      contract('read', 'fs.read', {
        parameters: parameters({ path: { type: 'string' } }, ['path']),
      }),
      contract('write', 'fs.write'),
    ]
    const operations = defineOperations([
      ['fs.write', operation],
      ['fs.read', operation],
    ])

    const specs = createContractTools(contracts, stages, operations)

    expect(specs.map((spec) => spec.name)).toEqual(['read', 'write'])
    expect(specs[0]?.contract).toBe(contracts[0])
    expect(specs[0]?.parameters).toBe(contracts[0]?.parameters)
    expect(specs[0]?.description).toBe('read description')
  })
})
