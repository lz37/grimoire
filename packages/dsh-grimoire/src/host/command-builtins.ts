import { CoreError } from 'arcanist'
import { TARGETCALL } from 'magehand'

import type { Arcanist, Json, Produced, ToolContract, ToolSpec } from 'arcanist'
import type { BuiltinFamily, CommandEntry } from 'magehand'

import type { ResourceFamily } from '#dsh-grimoire/host/command-resources'

type ContractSpec = ToolSpec & { readonly contract: ToolContract }

/** Static builtin families backed by Arcanist contracts; host tools are discovered live. */
type ContractFamily = Exclude<BuiltinFamily, 'host'>

function findContract(core: Arcanist, adapter: string): ContractSpec | undefined {
  return core.toolSpecs.find((item): item is ContractSpec => item.contract?.adapter === adapter)
}

export function contractSpec(core: Arcanist, adapter: string): ContractSpec {
  const spec = findContract(core, adapter)
  if (spec === undefined) throw new Error(`No tool contract for ${adapter}`)
  return spec
}

interface Route {
  readonly adapter: string
  readonly description?: string
  readonly omit?: readonly string[]
  readonly targets?: 'all' | 'job' | 'node' | 'ws'
}

const resources = {
  ls: { adapter: 'fs.read', description: 'List definitions in the visible command scope.' },
  read: { adapter: 'fs.read', targets: 'all', description: 'Read a page of a definition file.' },
  write: {
    adapter: 'fs.write',
    targets: 'all',
    description: 'Create a definition, or replace one read in the same shell call or job.',
  },
  edit: {
    adapter: 'fs.edit',
    targets: 'all',
    description: 'Edit a definition read in the same shell call or job.',
  },
  delete: {
    adapter: 'fs.delete',
    targets: 'all',
    description:
      'Delete a definition. Read every file being removed in the same shell call or job.',
    omit: ['recursive'],
  },
} as const satisfies Record<string, Route>

const routes: Readonly<Record<ContractFamily, Readonly<Record<string, Route>>>> = {
  result: {
    ls: { adapter: 'fs.read', omit: ['path'], description: "List this Agent's stored results." },
    read: { adapter: 'fs.read', description: 'Read one page by its opaque stored result path.' },
  },
  memory: {
    recall: { adapter: 'memory.recall', targets: 'all' },
    retain: { adapter: 'memory.retain', targets: 'all' },
    edit: { adapter: 'memory.edit', targets: 'all' },
    forget: { adapter: 'memory.forget', targets: 'all' },
    delete: { adapter: 'memory.delete', targets: 'all' },
  },
  skill: resources,
  command: resources,
  job: {
    ls: {
      adapter: 'job.list',
      targets: 'job',
      omit: ['targets'],
      description: 'List jobs on the selected control target.',
    },
    info: {
      adapter: 'job.kill',
      targets: 'job',
      description: 'Inspect one job by ID without waiting or stopping it.',
    },
    wait: {
      adapter: 'job.kill',
      targets: 'job',
      description: 'Wait for one job to finish. Cancellation stops only the wait.',
    },
    kill: { adapter: 'job.kill', targets: 'job' },
  },
  node: {
    ls: { adapter: 'node.info', description: "List the shell's node when it is authorized." },
    info: { adapter: 'node.info', targets: 'node' },
  },
  ws: {
    ls: { adapter: 'workspace.status', description: "List the shell's workspace, if any." },
    info: { adapter: 'workspace.status', targets: 'ws' },
  },
  reload: {
    reload: { adapter: 'target.reload', targets: 'all' },
  },
}

function isResource(family: ContractFamily): family is ResourceFamily {
  return family === 'skill' || family === 'command'
}

// oxlint-disable-next-line consistent-return -- The switch exhausts the target kinds; a default would hide catalog additions.
function matches(kind: NonNullable<Route['targets']>, target: string): boolean {
  switch (kind) {
    case 'all':
      return true
    case 'job':
      return target !== 'global'
    case 'node':
      return !target.startsWith('ws:')
    case 'ws':
      return target.startsWith('ws:')
  }
}

export function builtinEntries(
  core: Arcanist,
  family: ContractFamily,
  name: string,
  layers: readonly string[],
  memoryWritable: boolean,
): CommandEntry[] {
  if (!Object.hasOwn(routes[family], name)) return []
  if (family === 'memory' && name !== 'recall' && !memoryWritable) return []
  const route = routes[family][name]
  const spec =
    family === 'memory' ? findContract(core, route.adapter) : contractSpec(core, route.adapter)
  if (spec === undefined) return []
  const { parameters } = spec.contract
  const omit = new Set(['target', ...(route.omit ?? [])])
  if (family === 'memory') {
    omit.add('targets')
    omit.add('match')
  }
  const resource = isResource(family)
  if (resource) omit.add('path')
  if (resource && name === 'ls') omit.add('selector')
  const properties: Record<string, unknown> = Object.fromEntries(
    Object.entries(parameters.properties).filter(([key]) => !omit.has(key)),
  )
  const required = parameters.required.filter((key) => !omit.has(key))
  if (resource && name !== 'ls') {
    properties.name = { type: 'string', description: `The ${family} definition name.` }
    required.push('name')
    if (family === 'skill') {
      properties.file = {
        type: 'string',
        description: 'An attachment path relative to this skill.',
      }
    }
  }
  if (family === 'job' && name === 'wait') {
    properties.timeout_ms = contractSpec(
      core,
      'wait.settle',
    ).contract.parameters.properties.timeout_ms
  }
  const entry = {
    name,
    family,
    description: route.description ?? spec.description,
    schema: { ...parameters, properties, required },
  }
  const allowed = route.targets
  if (allowed === undefined) return [entry]
  const entries: CommandEntry[] = []
  for (const target of layers) {
    if (matches(allowed, target)) entries.push({ ...entry, target })
  }
  return entries
}

type Input = Record<string, unknown>

interface BuiltinCall {
  readonly layers: readonly string[]
  readonly job?: string
  resources(
    family: ResourceFamily,
    verb: string,
    adapter: string,
    target: string | undefined,
    input: Input,
  ): Promise<Produced>
  execute(adapter: string, target: string | undefined, args: Input): Promise<Produced>
  inspectJob(target: string, id: unknown): Promise<Produced>
}

/** Layer-free aggregations start from known authorized routes, never from full listings. */
async function oneRow(
  key: 'nodes' | 'workspaces',
  target: string | undefined,
  query: () => Promise<Produced>,
): Promise<Produced> {
  if (target === undefined) return { value: { [key]: [], total: 0 }, text: `No visible ${key}.` }
  const answer = await query()
  const next = publishedSelector(answer.value)
  return {
    ...answer,
    value: {
      [key]: [answer.value],
      total: 1,
      ...(next === undefined ? {} : { next_selector: [...next] }),
    },
  }
}

export function invokeBuiltin(
  call: BuiltinCall,
  family: ContractFamily,
  { name, target }: CommandEntry,
  input: Input,
): Promise<Produced> {
  const { adapter } = routes[family][name]
  if (family === 'result') {
    return call.execute(adapter, 'result', name === 'ls' ? { ...input, path: '.' } : input)
  }
  if (isResource(family)) return call.resources(family, name, adapter, target, input)
  if (family === 'memory') {
    // The command layer fixes the only target, including for JSON input.
    return call.execute(adapter, undefined, { ...input, targets: [target] })
  }
  if (family === 'job') {
    // All Job verbs have a captured node-control layer, never a default target.
    const layer = target!
    switch (name) {
      case 'ls':
        return call.execute(adapter, undefined, { ...input, targets: [layer] })
      case 'info':
        return call.inspectJob(layer, input.id)
      case 'wait': {
        const { id, timeout_ms } = input
        if (call.job !== undefined && call.job === id) {
          throw new CoreError('bad_frame', 'A job cannot wait for itself')
        }
        return call.execute('wait.settle', undefined, {
          jobs: [{ target: layer, id }],
          ...(timeout_ms === undefined ? {} : { timeout_ms }),
        })
      }
      case 'kill':
        // The caller's cancellation reason travels to the captured node-control layer.
        return call.execute(adapter, target, input)
    }
  }
  if ((family === 'node' || family === 'ws') && name === 'ls') {
    const prefix = family === 'node' ? 'node:' : 'ws:'
    const address = call.layers.find((layer) => layer.startsWith(prefix))
    return oneRow(family === 'node' ? 'nodes' : 'workspaces', address, () =>
      call.execute(adapter, address, input),
    )
  }
  return call.execute(adapter, target, input)
}

function publishedSelector(value: Json): readonly string[] | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { page } = value
  const next =
    value.next_selector ??
    (page !== null && typeof page === 'object' && !Array.isArray(page)
      ? page.next_selector
      : undefined)
  return Array.isArray(next) && next.every((part) => typeof part === 'string') ? next : undefined
}

/** Render a continuation from the producer's metadata, not arbitrary output text. */
export function builtinContinuation(entry: CommandEntry, args: Input, value: Json): string {
  const selector = publishedSelector(value)
  if (selector === undefined) return ''
  return `\nnext command: ${replayBuiltin(entry, { ...args, selector })}`
}

export function replayBuiltin(
  entry: Pick<CommandEntry, 'family' | 'name' | 'target'>,
  args: Input,
): string {
  const layer = entry.target === undefined ? '' : ` --layer ${shellQuote(entry.target)}`
  return `${TARGETCALL} ${entry.family} ${entry.name}${layer} -j ${shellQuote(JSON.stringify(args))}`
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}
