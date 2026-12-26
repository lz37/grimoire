import { CONTRACTS } from '#arcanist/contracts/catalog'

import type { ContractParameters, TargetKind, ToolContract } from '#arcanist/contracts/types'
import type { MemoryBinding } from '#arcanist/ports/memory'

export type Receiver = 'ws' | 'node' | 'global' | 'result'
export interface ProgramMethod {
  readonly contract: ToolContract
  readonly description: string
  readonly parameters: ContractParameters
}

/** The complete receiver surface the guest may project for one cell. */
export interface ProgramMethods {
  readonly ws: readonly string[]
  readonly node: readonly string[]
  readonly global: readonly string[]
  readonly result: readonly string[]
  /** Exact-address overrides for targets whose capability differs from their kind. */
  readonly targets?: Readonly<Record<string, readonly string[]>>
  /** Opaque per-target generation tokens captured by receivers at creation. */
  readonly tokens?: Readonly<Record<string, string>>
}

/** Memory contracts share the live Agent and target binding policy with direct tools. */
export function isMemoryAdapter(adapter: string): boolean {
  return adapter.startsWith('memory.')
}

/** Recall is the only memory action available to every role; the rest mutate memory. */
export function isMemoryWriteAdapter(adapter: string): boolean {
  return isMemoryAdapter(adapter) && adapter !== 'memory.recall'
}

const FS_METHODS: Record<string, readonly string[]> = {
  'fs.read': ['fs.readFile', 'fs.readdir'],
  'fs.write': ['fs.writeFile'],
  'fs.delete': ['fs.rm'],
  'fs.glob': ['fs.glob'],
  'fs.grep': ['fs.grep'],
}

const FS_DESCRIPTIONS: Record<string, string> = {
  'fs.readFile': 'Read the complete UTF-8 text of a file, without formatting.',
  'fs.readdir': 'List a directory as data.',
}

const EXCLUDED = new Set(['code_mode.run', 'subagent.start', 'default_target.set'])
const CATALOG = new Map(CONTRACTS.map((contract) => [contract.adapter, contract]))

export const MCP_LIST = CATALOG.get('mcp.list')!
export const MCP_DESCRIBE = CATALOG.get('mcp.tool_describe')!

function project(
  contract: ToolContract,
  keepSelector: boolean,
  removeRecursive: boolean,
): ContractParameters {
  const keep = (name: string) =>
    name !== 'target' &&
    (keepSelector || name !== 'selector') &&
    (!removeRecursive || name !== 'recursive')
  return {
    ...contract.parameters,
    properties: Object.fromEntries(
      Object.entries(contract.parameters.properties).filter(([name]) => keep(name)),
    ),
    required: contract.parameters.required.filter(keep),
  }
}

const EMPTY: ContractParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
}
const DESCRIBE_PARAMETERS: ContractParameters = {
  ...EMPTY,
  properties: { name: { type: 'string' } },
  required: ['name'],
}
export const DESCRIBE: ToolContract = {
  ...MCP_LIST,
  name: 'describe',
  description: 'Describe a method by name, or an MCP tool as server/tool.',
  adapter: 'program.describe',
  nextSelectable: false,
  parameters: {
    ...DESCRIBE_PARAMETERS,
    properties: {
      ...DESCRIBE_PARAMETERS.properties,
      target: MCP_LIST.parameters.properties.target,
    },
  },
}

function methodsFor(kind: TargetKind): ReadonlyMap<string, ProgramMethod> {
  const methods = new Map<string, ProgramMethod>()
  for (const contract of CONTRACTS) {
    if (EXCLUDED.has(contract.adapter)) continue
    const target = contract.targetKinds.find(
      ({ path }) => path.length === 1 && path[0] === 'target',
    )
    if (!target?.kinds.includes(kind)) continue
    const fsMethods = Object.hasOwn(FS_METHODS, contract.adapter)
      ? FS_METHODS[contract.adapter]
      : undefined
    if (fsMethods === undefined && contract.adapter.startsWith('fs.')) continue
    const parameters = project(
      contract,
      false,
      kind === 'global' && contract.adapter === 'fs.delete',
    )
    for (const name of fsMethods ?? [contract.name]) {
      methods.set(name, {
        contract,
        description: Object.hasOwn(FS_DESCRIPTIONS, name)
          ? FS_DESCRIPTIONS[name]
          : contract.description,
        parameters,
      })
    }
  }
  methods.set('tools', {
    contract: MCP_LIST,
    description: 'List the built-in and MCP methods on this receiver.',
    parameters: EMPTY,
  })
  methods.set('describe', {
    contract: DESCRIBE,
    description: DESCRIBE.description,
    parameters: DESCRIBE_PARAMETERS,
  })
  return methods
}

const READ = CATALOG.get('fs.read')!
export const RECEIVER_METHODS: Readonly<Record<Receiver, ReadonlyMap<string, ProgramMethod>>> = {
  ws: methodsFor('workspace'),
  node: methodsFor('node'),
  global: methodsFor('global'),
  result: new Map([
    [
      'read',
      { contract: READ, description: READ.description, parameters: project(READ, true, false) },
    ],
  ]),
}

/**
 * Project one Agent's method surface for the current prepared memory bindings.
 *
 * Non-memory members keep their contract-derived surface. Memory methods are
 * present only on exact prepared targets; recall is readable by every role and
 * the four mutations require host-confirmed write authority.
 */
export function projectMethods(
  bindings: ReadonlyMap<string, MemoryBinding>,
  writable: boolean,
  tokens?: Readonly<Record<string, string>>,
): ProgramMethods {
  const names = (receiver: Receiver, memory: boolean): string[] => {
    const result: string[] = []
    for (const [name, { contract }] of RECEIVER_METHODS[receiver]) {
      if (!isMemoryAdapter(contract.adapter)) {
        result.push(name)
        continue
      }
      if (!memory) continue
      if (isMemoryWriteAdapter(contract.adapter) && !writable) continue
      result.push(name)
    }
    return result
  }
  const targets: Record<string, string[]> = {}
  for (const [address, binding] of bindings) {
    const receiver: Exclude<Receiver, 'result'> =
      binding.target.kind === 'workspace' ? 'ws' : binding.target.kind
    targets[address] = names(receiver, true)
  }
  return {
    ws: names('ws', false),
    node: names('node', false),
    global: names('global', false),
    result: names('result', false),
    ...(Object.keys(targets).length === 0 ? {} : { targets }),
    ...(tokens === undefined || Object.keys(tokens).length === 0 ? {} : { tokens }),
  }
}

/** The safe kind fallback without any Agent's dynamic memory targets. */
export const PROGRAM_METHODS: ProgramMethods = projectMethods(new Map(), false)
