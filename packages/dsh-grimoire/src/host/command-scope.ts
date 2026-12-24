import {
  CoreError,
  evaluateTarget,
  parseTarget,
  programCatalog,
  requireAgentAccess,
} from 'arcanist'
import { MageHand, TOOLCALL } from 'magehand'
import { MAX_PROGRAM_BYTES } from 'sigil'

import { dispatchEvent } from '#dsh-grimoire/host/dispatch-events'

import type { Arcanist, CallContext, Produced, Scope } from 'arcanist'
import type { CommandEntry } from 'magehand'
import type { McpDescribeResult } from 'sigil'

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
    ? `${TOOLCALL}: partial LSP result: failed server(s): ${failed.join(', ')}`
    : undefined
}

/** Captured by an authenticated shell, not constructed from CLI arguments. */
export class CommandScope {
  readonly #core: Arcanist
  readonly #scope: Scope
  readonly #registration?: string
  readonly #current: () => boolean
  readonly #layers: string[]

  constructor(core: Arcanist, scope: Scope, current: () => boolean) {
    this.#core = core
    this.#scope = scope
    this.#current = current
    this.#layers = [`node:${scope.node}`, 'global']
    if (scope.workspace) {
      const where = core.locateWorkspace(scope.workspace)
      if (where.kind !== 'unique' || where.node !== scope.node || where.path !== scope.root)
        throw stale()
      this.#registration = where.registration
      this.#layers.unshift(`ws:${scope.workspace}`)
    }
  }

  check(): void {
    if (!this.#current()) throw stale()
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

  #visible(call: CallContext, target: string): boolean {
    const { permissions } = requireAgentAccess(this.#core.access.get(call.agentId), call.agentId)
    return evaluateTarget(permissions, parseTarget(target), this.#scope.node) === 'allow'
  }

  async #execute(
    call: CallContext,
    method: string,
    target: string,
    args: Record<string, unknown>,
  ): Promise<Produced & { readonly warning?: string }> {
    this.check()
    const spec = this.#core.toolSpecs.find((item) => item.name === method)
    if (!spec) throw new Error(`No contract for ${method}`)
    const ctx = this.#core.contextFor({
      ...call,
      program: {
        maxBytes: MAX_PROGRAM_BYTES,
        budget: call.program?.budget,
        checkOrigin: () => this.check(),
      },
    })
    const result = await spec.execute({ ...args, target }, ctx)
    const warning = spec.contract?.adapter.startsWith('lsp.')
      ? partialLspWarning(result)
      : undefined
    dispatchEvent('bridge', method, target, args, result, warning !== undefined)
    if (result.isError) throw new Error(result.text ?? `${target} ${method} failed`)
    return warning === undefined ? result : { ...result, warning }
  }

  async #schema(call: CallContext, entry: CommandEntry): Promise<Record<string, unknown>> {
    if (!entry.server) return entry.schema
    const desc = await this.#execute(call, 'mcp_tool_describe', entry.target, {
      server: entry.server,
      tool: entry.name,
    })
    const { tool } = desc.value as unknown as McpDescribeResult
    return (tool.inputSchema ?? {}) as Record<string, unknown>
  }

  async #entries(call: CallContext, target: string): Promise<CommandEntry[]> {
    const entries: CommandEntry[] = []
    if (target.startsWith('ws:')) {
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
    }
    const servers = await programCatalog(this.#core, call, target)
    for (const { server, tools } of servers) {
      for (const { name, description } of tools) {
        entries.push({ target, server, name, description: description ?? '', schema: {} })
      }
    }
    return entries
  }

  async catalog(call: CallContext, initial?: MageHand): Promise<MageHand> {
    this.check()
    const layers = this.#layers.filter((target) => this.#visible(call, target))
    const lists = await Promise.all(layers.map((target) => this.#entries(call, target)))
    this.check()
    const entries = lists.flatMap((list, i) => (this.#visible(call, layers[i]) ? list : []))
    return new MageHand(entries, (entry) => this.#schema(call, entry), initial)
  }

  async invoke(call: CallContext, entry: CommandEntry, input: Record<string, unknown>) {
    const method = entry.server === undefined ? entry.name : 'mcp_tool_call'
    const output =
      entry.server === undefined
        ? await this.#execute(call, method, entry.target, input)
        : await this.#execute(call, method, entry.target, {
            server: entry.server,
            tool: entry.name,
            arguments: input,
          })
    if (output.program && output.program.status !== 'complete' && output.warning === undefined) {
      throw new Error(
        `${output.program.reason ?? output.program.status}: ${output.text ?? 'incomplete tool output'}`,
      )
    }
    const value = output.program ? output.program.value : output.value
    const text = output.text ?? JSON.stringify(value)
    return { value, text, warning: output.warning }
  }
}

function stale(): CoreError {
  return new CoreError(
    'precondition_failed',
    'Shell command channel or workspace registration changed',
  )
}
