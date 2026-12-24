import { CommandUsageError, isSchemaRecord, isUnixAlias, prepare } from '#magehand/core'
import { renderInvocationResult, renderListings } from '#magehand/render'
import { TOOLCALL } from '#magehand/types'

import type {
  CommandEntry,
  CommandInvoke,
  CommandKind,
  CommandLayer,
  CommandListing,
  CommandResult,
  CommandView,
  SchemaResolver,
} from '#magehand/types'

export { TOOLCALL }
export type {
  CommandEntry,
  CommandInvoke,
  CommandInvokeResult,
  CommandKind,
  CommandLayer,
  CommandResult,
  SchemaResolver,
} from '#magehand/types'

const LAYER_ORDER: readonly CommandLayer[] = ['ws', 'node', 'global']

function targetLayer(target: string): CommandLayer {
  if (target === 'global') return 'global'
  if (target.startsWith('node:') && target.length > 'node:'.length) return 'node'
  if (target.startsWith('ws:') && target.length > 'ws:'.length) return 'ws'
  throw new Error(
    `command entry has invalid target '${target}'; expected global, node:<node>, or ws:<workspace>`,
  )
}

function validateEntry(entry: CommandEntry): void {
  if (typeof entry.target !== 'string' || entry.target.length === 0) {
    throw new Error('command entry target must be a non-empty string')
  }
  if (typeof entry.name !== 'string' || entry.name.length === 0) {
    throw new Error('command entry name must be a non-empty string')
  }
  if (typeof entry.description !== 'string') {
    throw new Error(`command entry '${entry.name}' description must be a string`)
  }
  if (
    entry.server !== undefined &&
    (typeof entry.server !== 'string' || entry.server.length === 0)
  ) {
    throw new Error(`command entry '${entry.name}' server must be a non-empty string`)
  }
  if (!isSchemaRecord(entry.schema)) {
    throw new Error(`command entry '${entry.name}' schema must be an object`)
  }
}

function programName(command: string): string {
  const base = command.slice(command.lastIndexOf('/') + 1)
  return base.length === 0 ? TOOLCALL : base
}

function uniqueViews(views: readonly CommandView[]): CommandView[] {
  return [...new Set(views)]
}

function success(stdout: string): CommandResult {
  return { stdout, stderr: '', exit_code: 0 }
}

/**
 * CLI-facing catalog of the MCP and LSP tools visible to one shell.
 *
 * The host supplies authorized entries, fresh schemas and dispatch. Resolve
 * aliases against that catalog before asking the shared core to parse values.
 */
export class MageHand {
  readonly names: readonly string[]
  readonly #views: readonly CommandView[]
  readonly #aliasSet: ReadonlySet<string>
  readonly #resolveSchema: SchemaResolver | undefined
  readonly #initial?: MageHand

  constructor(
    entries: readonly CommandEntry[],
    resolveSchema?: SchemaResolver,
    initial?: MageHand,
  ) {
    this.#resolveSchema = resolveSchema
    this.#initial = initial
    const views: CommandView[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      validateEntry(entry)
      const kind: CommandKind = entry.server === undefined ? 'lsp' : 'mcp'
      const layer = targetLayer(entry.target)
      const identity = `${kind}\0${entry.target}\0${entry.server ?? ''}\0${entry.name}`
      if (seen.has(identity)) continue
      seen.add(identity)
      if (kind === 'mcp') {
        const server = entry.server!
        const fullName = `mcp__${layer}__${server}_${entry.name}`
        const shortName = `mcp__${server}_${entry.name}`
        views.push({
          entry,
          kind,
          layer,
          aliases: [fullName, shortName],
          fullName,
          shortName,
        })
      } else {
        const method = entry.name.startsWith('lsp_') ? entry.name.slice(4) : entry.name
        if (method.length === 0) {
          throw new Error(`command entry '${entry.name}' has an empty LSP method`)
        }
        const lspName = `lsp_${method}`
        views.push({ entry, kind, layer, aliases: [lspName], lspName, method })
      }
    }
    this.#views = views
    const aliases = new Set<string>()
    for (const view of views) {
      for (const alias of view.aliases) {
        if (isUnixAlias(alias)) aliases.add(alias)
      }
    }
    this.#aliasSet = aliases
    this.names = [...aliases].toSorted()
  }

  /** Resolve one PATH alias name to the entry it currently addresses. */
  resolveAlias(name: string): CommandEntry {
    return this.#resolveAlias(name).entry
  }

  async execute(
    command: string,
    args: readonly string[],
    invoke: CommandInvoke,
  ): Promise<CommandResult> {
    const program = programName(command)
    try {
      const action = await prepare(
        program,
        args,
        (route) => {
          switch (route.kind) {
            case 'alias':
              return this.#resolveAlias(route.name)
            case 'mcp':
              return this.#findMcp(route.layer, route.server, route.tool)
            case 'lsp':
              return this.#findLsp(route.method)
          }
        },
        this.#resolveSchema,
      )
      if (action.kind === 'output') return success(action.stdout)
      if (action.kind === 'list') {
        return success(
          renderListings(
            this.names.map((name) => this.#listingForAlias(name)),
            action.json,
          ),
        )
      }
      const result = await invoke(action.entry, action.input)
      if (result === null || typeof result !== 'object' || typeof result.text !== 'string') {
        throw new Error(`tool invocation for '${action.entry.name}' returned an invalid result`)
      }
      return renderInvocationResult(result, action.json)
    } catch (error) {
      if (error instanceof CommandUsageError) {
        return { stdout: '', stderr: `${program}: ${error.message}\n`, exit_code: 2 }
      }
      const detail = error instanceof Error ? error.message : String(error)
      return {
        stdout: '',
        stderr: `${program}: ${detail.length > 0 ? detail : 'command failed'}\n`,
        exit_code: 1,
      }
    }
  }

  #candidatesFor(name: string): {
    readonly full: readonly CommandView[]
    readonly short: readonly CommandView[]
    readonly lsp: readonly CommandView[]
    readonly all: readonly CommandView[]
  } {
    const full = this.#views.filter((view) => view.kind === 'mcp' && view.fullName === name)
    const short = this.#views.filter((view) => view.kind === 'mcp' && view.shortName === name)
    const lsp = this.#views.filter((view) => view.kind === 'lsp' && view.lspName === name)
    return { full, short, lsp, all: uniqueViews([...full, ...short, ...lsp]) }
  }

  #ambiguous(name: string, candidates: readonly CommandView[]): CommandUsageError {
    const matches = candidates
      .map((view) =>
        view.kind === 'mcp'
          ? `${view.entry.target} (${view.entry.server}/${view.entry.name})`
          : `${view.entry.target} (${view.entry.name})`,
      )
      .join(', ')
    const mcp = candidates.some((view) => view.kind === 'mcp')
    const hint = mcp
      ? "; use 'toolcall mcp <layer> <server> <tool>' or a full layered alias"
      : '; name the LSP tool through a single workspace'
    return new CommandUsageError(`ambiguous command '${name}': ${matches}${hint}`)
  }

  #resolveAlias(name: string): CommandView {
    const view = this.#chooseAlias(name)
    // The same spelling may be used as a PATH command or a toolcall subcommand.
    if (this.#initial && this.#initial.#aliasSet.has(name)) {
      const prior = this.#initial.#chooseAlias(name).entry
      const { target, server, name: tool } = view.entry
      if (prior.target !== target || prior.server !== server || prior.name !== tool)
        throw new CommandUsageError('Alias changed; select the intended layer with toolcall mcp')
    }
    return view
  }

  #chooseAlias(name: string): CommandView {
    if (!this.#aliasSet.has(name)) {
      throw new CommandUsageError(
        `unknown command '${name}'; run 'toolcall ls' to list available commands`,
      )
    }
    const candidates = this.#candidatesFor(name)
    if (candidates.all.length === 1) return candidates.all[0]
    if (candidates.full.length > 0 || candidates.lsp.length > 0) {
      throw this.#ambiguous(name, candidates.all)
    }
    for (const layer of LAYER_ORDER) {
      const inLayer = candidates.short.filter((view) => view.layer === layer)
      if (inLayer.length === 1) return inLayer[0]
      if (inLayer.length > 1) throw this.#ambiguous(name, inLayer)
    }
    throw new CommandUsageError(`unknown command '${name}'`)
  }

  #listingForAlias(name: string): CommandListing {
    const candidates = this.#candidatesFor(name)
    if (candidates.all.length === 1) {
      return {
        name,
        description: candidates.all[0].entry.description,
        view: candidates.all[0],
        ambiguous: false,
      }
    }
    if (candidates.full.length > 0 || candidates.lsp.length > 0) {
      return {
        name,
        description: candidates.all[0].entry.description,
        view: candidates.all[0],
        ambiguous: true,
      }
    }
    for (const layer of LAYER_ORDER) {
      const inLayer = candidates.short.filter((view) => view.layer === layer)
      if (inLayer.length === 1) {
        return {
          name,
          description: inLayer[0].entry.description,
          view: inLayer[0],
          ambiguous: false,
        }
      }
      if (inLayer.length > 1) {
        return {
          name,
          description: inLayer[0].entry.description,
          view: inLayer[0],
          ambiguous: true,
        }
      }
    }
    return {
      name,
      description: candidates.all[0].entry.description,
      view: candidates.all[0],
      ambiguous: true,
    }
  }

  #findMcp(layer: string, server: string, tool: string): CommandView {
    if (layer !== 'ws' && layer !== 'node' && layer !== 'global') {
      throw new CommandUsageError(`invalid layer '${layer}'; expected ws, node, or global`)
    }
    const candidates = this.#views.filter(
      (view) =>
        view.kind === 'mcp' &&
        view.layer === layer &&
        view.entry.server === server &&
        view.entry.name === tool,
    )
    if (candidates.length === 0) {
      throw new CommandUsageError(
        `no MCP tool '${server}/${tool}' is available in the ${layer} layer`,
      )
    }
    if (candidates.length > 1) {
      const targets = candidates.map((view) => view.entry.target).join(', ')
      throw new CommandUsageError(
        `ambiguous MCP tool '${server}/${tool}' in the ${layer} layer: ${targets}`,
      )
    }
    return candidates[0]
  }

  #findLsp(method: string): CommandView {
    const normalized = method.startsWith('lsp_') ? method.slice(4) : method
    if (normalized.length === 0) {
      throw new CommandUsageError(`invalid LSP method '${method}'`)
    }
    const candidates = this.#views.filter(
      (view) => view.kind === 'lsp' && view.method === normalized,
    )
    if (candidates.length === 0) {
      throw new CommandUsageError(`no LSP tool '${method}' is available`)
    }
    if (candidates.length > 1) {
      const targets = candidates.map((view) => view.entry.target).join(', ')
      throw new CommandUsageError(`ambiguous LSP tool '${method}': ${targets}`)
    }
    return candidates[0]
  }
}
