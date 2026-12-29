import { CONTRACTS } from '#arcanist/contracts/catalog'
import { memoryVisible } from '#arcanist/memory/visibility'

import type { ContractParameters, TargetKind, ToolContract } from '#arcanist/contracts/types'
import type { MemoryRole } from '#arcanist/memory/visibility'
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
  /** Host session tools visible to the guest as `host.<name>`. */
  readonly host?: readonly string[]
  /** Opaque generation of the host tool registrations in this cell. */
  readonly hostGeneration?: string
  /** Native standalone `transfer()` is available in this host. */
  readonly transfer?: boolean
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

// Session/control tools that must not become target receiver methods. Subagent
// creation stays available through the host session surface only, and these
// operations have no meaningful synthetic receiver target.
const EXCLUDED: Readonly<Record<string, true>> = {
  'code_mode.run': true,
  'subagent.start': true,
  'subagent.fork': true,
  'default_target.set': true,
  'fs.apply_patch': true,
  'fs.present': true,
  'job.kill': true,
  'transfer.run': true,
}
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
export const EMPTY_PARAMETERS = EMPTY
export const DESCRIBE_PARAMETERS: ContractParameters = {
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
    if (Object.hasOwn(EXCLUDED, contract.adapter)) continue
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

const TRANSFER_ENABLED = CONTRACTS.some((contract) => contract.adapter === 'transfer.run')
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

function visibleNames(receiver: Receiver, role: MemoryRole): string[] {
  const result: string[] = []
  for (const [name, { contract }] of RECEIVER_METHODS[receiver]) {
    if (memoryVisible(role, contract.adapter)) result.push(name)
  }
  return result
}

/**
 * Project one Agent's method surface for the current prepared memory bindings.
 *
 * Non-memory members keep their contract-derived surface. Memory methods are
 * present only on exact prepared targets and follow the shared role rule.
 */
export function projectMethods(
  bindings: ReadonlyMap<string, MemoryBinding>,
  writable: boolean,
  tokens?: Readonly<Record<string, string>>,
  transfer = TRANSFER_ENABLED,
): ProgramMethods {
  const role: MemoryRole = writable ? 'writer' : 'reader'
  const targets: Record<string, string[]> = {}
  for (const [address, binding] of bindings) {
    const receiver: Exclude<Receiver, 'result'> =
      binding.target.kind === 'workspace' ? 'ws' : binding.target.kind
    targets[address] = visibleNames(receiver, role)
  }
  return {
    ws: visibleNames('ws', 'off'),
    node: visibleNames('node', 'off'),
    global: visibleNames('global', 'off'),
    result: visibleNames('result', 'off'),
    ...(Object.keys(targets).length === 0 ? {} : { targets }),
    ...(tokens === undefined || Object.keys(tokens).length === 0 ? {} : { tokens }),
    ...(transfer ? { transfer: true } : {}),
  }
}

/** The safe kind fallback without any Agent's dynamic memory targets. */
export const PROGRAM_METHODS: ProgramMethods = projectMethods(new Map(), false)
