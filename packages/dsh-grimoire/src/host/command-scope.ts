import {
  CoreError,
  evaluateTarget,
  formatTarget,
  inspectBridgeJob,
  interactionUnavailable,
  parseTarget,
  programCatalog,
  requireAgentAccess,
} from 'arcanist'
import { MageHand, TARGETCALL } from 'magehand'
import { MAX_PROGRAM_BYTES } from 'sigil'

import {
  builtinContinuation,
  builtinEntries,
  contractSpec,
  invokeBuiltin,
  replayBuiltin,
} from '#dsh-grimoire/host/command-builtins'
import { CommandResources } from '#dsh-grimoire/host/command-resources'
import { dispatchEvent } from '#dsh-grimoire/host/dispatch-events'

import type { Arcanist, CallContext, Produced, ResolvedTarget, Scope, ToolSpec } from 'arcanist'
import type { CommandEntry, CommandInvokeResult, CommandRoute } from 'magehand'

import type { ResourceCatalogFactory } from '#dsh-grimoire/host/command-resources'

export type CommandContext = CallContext & { readonly bridge: NonNullable<CallContext['bridge']> }

interface HostBinding {
  readonly name: string
  readonly token: string
  readonly destination: string
}

// An empty answer is useful. Neither a missing answer nor a list of failures is.
function partialLspWarning({ program, isError }: Produced): string | undefined {
  if (isError || program?.status !== 'partial' || program.reason !== 'server_error')
    return undefined
  const { value } = program
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { servers } = value
  if (!Array.isArray(servers)) return undefined
  const failed: string[] = []
  let answered = false
  for (const row of servers) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.server !== 'string')
      return undefined
    if (row.error) failed.push(row.server)
    else if (
      Array.isArray(row.locations) ||
      Array.isArray(row.diagnostics) ||
      Array.isArray(row.symbols) ||
      typeof row.contents === 'string'
    )
      answered = true
  }
  return answered && failed.length
    ? `${TARGETCALL}: partial LSP result: failed server(s): ${failed.join(', ')}`
    : undefined
}

/** Captured by an authenticated shell, not constructed from CLI arguments. */
export class CommandScope {
  readonly #core: Arcanist
  readonly #agentId: string
  readonly #scope: Scope
  readonly #registration?: string
  readonly #current: () => boolean
  readonly #layers: string[]
  readonly #resources = new CommandResources()
  readonly #resourceCatalog: ResourceCatalogFactory
  readonly #hostMethods = new WeakMap<CommandEntry, HostBinding>()

  constructor(
    core: Arcanist,
    agentId: string,
    scope: Scope,
    current: () => boolean,
    resourceCatalog: ResourceCatalogFactory,
  ) {
    this.#core = core
    this.#agentId = agentId
    this.#scope = scope
    this.#current = current
    this.#resourceCatalog = resourceCatalog
    this.#layers = [`node:${scope.node}`, 'global']
    if (scope.workspace) {
      const where = core.locateWorkspace(scope.workspace)
      if (
        where.kind !== 'unique' ||
        where.node !== scope.node ||
        where.path !== scope.root ||
        where.registration === undefined
      )
        throw stale()
      this.#registration = where.registration
      this.#layers.unshift(`ws:${scope.workspace}`)
    }
  }

  check(): void {
    if (!this.#current()) throw stale()
    this.#checkLayer(this.#layers[0])
    const { workspace, node, root } = this.#scope
    if (!workspace) return
    const where = this.#core.locateWorkspace(workspace)
    if (
      where.kind !== 'unique' ||
      where.node !== node ||
      where.path !== root ||
      where.registration !== this.#registration
    )
      throw stale()
  }

  #visible(target: string): boolean {
    const { permissions } = requireAgentAccess(this.#core.access.get(this.#agentId), this.#agentId)
    return evaluateTarget(permissions, parseTarget(target), this.#scope.node) === 'allow'
  }

  #checkLayer(layer: string): void {
    if (!this.#layers.includes(layer) || !this.#visible(layer)) {
      throw new CoreError('target_denied', `Shell command channel cannot address ${layer}`)
    }
  }

  #allowed(target: ResolvedTarget): boolean {
    if (target.kind !== 'global' && target.node !== this.#scope.node) return false
    const layer = formatTarget(target)
    return this.#layers.includes(layer) && this.#visible(layer)
  }

  /** Canonical address of the script that would receive a host tool's result. */
  #destination(): string {
    const { workspace, node } = this.#scope
    return formatTarget(
      workspace === undefined ? { kind: 'node', node } : { kind: 'workspace', workspace },
    )
  }

  #hostEntries(call: CallContext): CommandEntry[] {
    call.signal.throwIfAborted()
    this.check()
    const destination = this.#destination()
    const host = this.#core.contextFor(call).hostTools
    const methods = host === undefined ? [] : host.list(call, destination)
    call.signal.throwIfAborted()
    this.check()
    const entries: CommandEntry[] = [
      {
        family: 'host',
        name: 'ls',
        description: 'List session host tools available to this script.',
        schema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      },
    ]
    for (const method of methods) {
      if (method.name === 'ls') continue
      const { parameters } = method
      const schema =
        typeof parameters === 'object' && parameters !== null && !Array.isArray(parameters)
          ? // oxlint-disable-next-line no-unsafe-type-assertion -- Only the record shape is required; schema fields stay unknown.
            (parameters as CommandEntry['schema'])
          : { type: 'unknown' }
      const entry: CommandEntry = {
        family: 'host',
        name: method.name,
        description: method.description,
        schema,
      }
      this.#hostMethods.set(entry, { name: method.name, token: method.token, destination })
      entries.push(entry)
    }
    return entries
  }

  async #execute(
    call: CallContext,
    spec: ToolSpec,
    target: string | undefined,
    args: Record<string, unknown>,
  ): Promise<Produced> {
    call.signal.throwIfAborted()
    this.check()
    if (target !== undefined && target !== 'result') this.#checkLayer(target)
    const ctx = this.#core.contextFor(
      target !== 'result'
        ? call
        : {
            ...call,
            checkMemorySnapshot: (bindings) => {
              call.checkMemorySnapshot?.(bindings)
              for (const { target: participant } of bindings) {
                if (!this.#allowed(participant)) {
                  throw new CoreError('target_denied', 'Shell cannot read this memory snapshot')
                }
              }
            },
          },
    )
    const result = await spec.execute(target === undefined ? args : { ...args, target }, ctx)
    call.signal.throwIfAborted()
    this.check()
    if (target !== undefined && target !== 'result') this.#checkLayer(target)
    return result
  }

  async #schema(call: CallContext, entry: CommandEntry): Promise<Record<string, unknown>> {
    if (entry.server === undefined) return entry.schema
    const desc = await this.#execute(
      call,
      contractSpec(this.#core, 'mcp.tool_describe'),
      entry.target,
      {
        server: entry.server,
        tool: entry.name,
      },
    )
    if (desc.isError) throw new Error(desc.text ?? 'MCP schema lookup failed')
    const { value } = desc
    const tool =
      typeof value === 'object' && value !== null && !Array.isArray(value) ? value.tool : undefined
    if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) {
      throw new Error('MCP description has no tool record')
    }
    const schema = tool.inputSchema
    if (schema === undefined || schema === null) return {}
    if (typeof schema !== 'object' || Array.isArray(schema)) {
      throw new Error('MCP description has an invalid input schema')
    }
    return schema
  }

  #lsp(target: string | undefined): CommandEntry[] {
    if (target === undefined) return []
    const entries: CommandEntry[] = []
    for (const spec of this.#core.toolSpecs) {
      if (!spec.contract?.adapter.startsWith('lsp.')) continue
      const {
        properties: { target: _target, selector: _selector, ...properties },
        required,
      } = spec.contract.parameters
      entries.push({
        target,
        name: spec.name,
        description: spec.description,
        schema: {
          type: 'object',
          properties,
          required: required.filter((key) => key !== 'target' && key !== 'selector'),
          additionalProperties: false,
        },
      })
    }
    return entries
  }

  async #mcp(call: CallContext, targets: readonly string[]): Promise<CommandEntry[]> {
    const lists = await Promise.all(
      targets.map((target) => programCatalog(this.#core, call, target)),
    )
    this.check()
    const entries: CommandEntry[] = []
    for (const [i, servers] of lists.entries()) {
      const target = targets[i]
      this.#checkLayer(target)
      for (const { server, tools } of servers) {
        for (const { name, description, required } of tools) {
          entries.push({
            target,
            server,
            name,
            description: description ?? '',
            schema: {},
            ...(required === undefined || required.length === 0 ? {} : { required }),
          })
        }
      }
    }
    return entries
  }

  async catalog(call: CallContext, route?: CommandRoute, initial?: MageHand): Promise<MageHand> {
    call.signal.throwIfAborted()
    this.check()
    const layers = this.#layers.filter((target) => this.#visible(target))
    if (route?.kind === 'reload') {
      return new MageHand(builtinEntries(this.#core, 'reload', 'reload', layers, false))
    }
    if (route?.kind === 'entry') {
      if (route.family === 'host') {
        return new MageHand(this.#hostEntries(call), undefined, undefined, (family, verb) =>
          family === 'host' && verb === 'ask_user_question' ? interactionUnavailable() : undefined,
        )
      }
      const writable =
        route.family === 'memory' &&
        this.#core.contextFor(call).memory?.canWrite(this.#agentId) === true
      return new MageHand(builtinEntries(this.#core, route.family, route.verb, layers, writable))
    }
    if (route?.kind === 'builtin') return new MageHand([])
    const aliases = route === undefined || route.kind === 'alias' || route.kind === 'list'
    const program = { ...call, program: { maxBytes: MAX_PROGRAM_BYTES } }
    const entries =
      aliases || route?.kind === 'lsp'
        ? this.#lsp(layers.find((layer) => layer.startsWith('ws:')))
        : []
    if (aliases || route?.kind === 'mcp') {
      const targets =
        route?.kind === 'mcp'
          ? layers.filter((layer) => layer === route.layer || layer.startsWith(`${route.layer}:`))
          : layers
      entries.push(...(await this.#mcp(program, targets)))
    }
    return new MageHand(entries, (entry) => this.#schema(program, entry), initial)
  }

  async invoke(
    call: CommandContext,
    entry: CommandEntry,
    args: Record<string, unknown>,
    job: string | undefined,
  ) {
    const { family, target, server, name } = entry
    if (target !== undefined) this.#checkLayer(target)
    if (family === 'host') return this.#host(call, entry, args)
    if (family !== undefined) {
      const layers = this.#layers.filter((layer) => this.#visible(layer))
      const output = await invokeBuiltin(
        {
          layers,
          job,
          inspectJob: async (layer, id) => {
            const answer = await inspectBridgeJob(this.#core, call, { target: layer, id })
            dispatchEvent('bridge', 'job.get', layer, { id }, answer)
            return answer
          },
          resources: (kind, verb, adapter, layer, input) => {
            const resources = this.#resourceCatalog({
              agentId: this.#agentId,
              checkOrigin: () => {
                call.signal.throwIfAborted()
                this.check()
              },
              targets: () => layers,
              allowTarget: (resolved) => this.#allowed(resolved),
            })
            return this.#resources.invoke(
              {
                ...resources,
                signal: call.signal,
                query: async (load) => {
                  const slot = await call.bridge.budget.acquire({
                    agent: this.#agentId,
                    node: this.#scope.node,
                    service: 'targetcall.resources',
                    signal: call.signal,
                  })
                  try {
                    call.signal.throwIfAborted()
                    this.check()
                    slot.markDispatched()
                    return await load()
                  } finally {
                    slot.release()
                  }
                },
                execute: (method, resourceTarget, resourceArgs, files) =>
                  this.#builtin(
                    { ...call, bridge: { ...call.bridge, files } },
                    method,
                    resourceTarget,
                    resourceArgs,
                  ),
              },
              kind,
              verb,
              adapter,
              layer,
              input,
            )
          },
          execute: (adapter, layer, input) => this.#builtin(call, adapter, layer, input),
        },
        family,
        entry,
        args,
      )
      // No aggregate is delivered after one of its admitted layers was revoked.
      call.signal.throwIfAborted()
      this.check()
      if (target !== undefined) this.#checkLayer(target)
      else if (family !== 'result') {
        for (const layer of layers) this.#checkLayer(layer)
      }
      if (output.isError) throw new Error(output.text ?? `${family} ${name} failed`)
      const text =
        (output.text ?? JSON.stringify(output.value)) +
        builtinContinuation(entry, args, output.value)
      return { value: output.value, text }
    }

    const lsp = server === undefined
    const spec = lsp
      ? this.#core.toolSpecs.find((item) => item.name === name)
      : contractSpec(this.#core, 'mcp.tool_call')
    if (spec === undefined) throw new Error(`No tool contract for ${name}`)
    const input = lsp ? args : { server, tool: name, arguments: args }
    const output = await this.#execute(
      { ...call, program: { maxBytes: MAX_PROGRAM_BYTES } },
      spec,
      target,
      input,
    )
    const warning = lsp ? partialLspWarning(output) : undefined
    dispatchEvent('bridge', spec.name, target, input, output, warning !== undefined)
    if (output.isError) throw new Error(output.text ?? `${target} ${spec.name} failed`)
    if (output.program && output.program.status !== 'complete' && warning === undefined) {
      const stored = output.execution?.stored
      const next =
        stored === undefined
          ? ''
          : `\nRecover stdout with ${replayBuiltin(
              { family: 'result', name: 'read' },
              { path: stored.path, selector: stored.selector },
            )}`
      throw new Error(
        `${output.program.reason ?? output.program.status}: ${output.text ?? 'incomplete tool output'}${next}`,
      )
    }
    const value = output.program === undefined ? output.value : (output.program.value ?? null)
    const text = output.text ?? JSON.stringify(value)
    return { value, text, warning }
  }

  async #host(
    call: CommandContext,
    entry: CommandEntry,
    input: Record<string, unknown>,
  ): Promise<CommandInvokeResult> {
    call.signal.throwIfAborted()
    this.check()
    const destination = this.#destination()
    const host = this.#core.contextFor(call).hostTools
    if (entry.name === 'ls') {
      const methods = host === undefined ? [] : host.list(call, destination)
      call.signal.throwIfAborted()
      this.check()
      const tools = methods.map(({ name, description }) => ({ name, description }))
      const text = tools
        .map(({ name, description }) => {
          const summary = description.replace(/\s+/gu, ' ').trim()
          return summary.length > 0 ? `${name}  ${summary}` : name
        })
        .join('\n')
      return {
        value: { tools, total: tools.length },
        text: text.length === 0 ? '' : `${text}\n`,
      }
    }
    const binding = this.#hostMethods.get(entry)
    if (
      binding === undefined ||
      binding.name !== entry.name ||
      binding.destination !== destination
    ) {
      throw staleHost()
    }
    if (host === undefined) throw staleHost()
    // The frozen binding is passed to the owning live check, which distinguishes
    // an unavailable foreground question from a stale registration.
    const output = await host.invoke(call, binding.name, input, destination, binding.token)
    call.signal.throwIfAborted()
    this.check()
    if (output.isError) throw new Error(output.text ?? `${binding.name} failed`)
    dispatchEvent('bridge', binding.name, destination, input, output)
    const value = output.program === undefined ? output.value : (output.program.value ?? null)
    return { value, text: output.text ?? JSON.stringify(value) }
  }

  async #builtin(
    call: CallContext,
    adapter: string,
    target: string | undefined,
    input: Record<string, unknown>,
  ) {
    const spec = contractSpec(this.#core, adapter)
    const output = await this.#execute(call, spec, target, input)
    dispatchEvent('bridge', spec.name, target, input, output)
    if (output.isError) throw new Error(output.text ?? `${spec.name} failed`)
    return output
  }
}

function stale(): CoreError {
  return new CoreError(
    'precondition_failed',
    'Shell command channel or workspace registration changed',
  )
}

function staleHost(): CoreError {
  return new CoreError('precondition_failed', 'Host tool registration changed; discover it again', {
    reason: 'stale_registration',
    dispatched: false,
  })
}
