import { CONTRACTS } from '#arcanist/contracts/catalog'

import type { ContractParameters, TargetKind, ToolContract } from '#arcanist/contracts/types'

export type Receiver = 'ws' | 'node' | 'global' | 'result'
export interface ProgramMethod {
  readonly contract: ToolContract
  readonly description: string
  readonly parameters: ContractParameters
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

export const PROGRAM_METHODS: Record<string, string[]> = {
  ws: [...RECEIVER_METHODS.ws.keys()],
  node: [...RECEIVER_METHODS.node.keys()],
  global: [...RECEIVER_METHODS.global.keys()],
  result: [...RECEIVER_METHODS.result.keys()],
}
