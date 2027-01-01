import { CommandUsageError, isSchemaRecord, isUnixAlias, prepare } from '#magehand/core'
import { renderInvocationResult, renderListings } from '#magehand/render'
import { BUILTIN_FAMILIES, TARGETCALL, TARGETCALL_ALIASES } from '#magehand/types'

import type {
  BuiltinFamily,
  CommandEntry,
  CommandInvoke,
  CommandLayer,
  CommandListing,
  CommandResult,
  CommandView,
  SchemaResolver,
} from '#magehand/types'

export { BUILTIN_FAMILIES, TARGETCALL, TARGETCALL_ALIASES } from '#magehand/types'
export { classify, CommandUsageError } from '#magehand/core'
export type {
  BuiltinFamily,
  CommandEntry,
  CommandInvoke,
  CommandInvokeResult,
  CommandKind,
  CommandLayer,
  CommandResult,
  CommandRoute,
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
  const family: unknown = entry.family
  if (family !== undefined) {
    const families: readonly unknown[] = BUILTIN_FAMILIES
    if (!families.includes(family)) {
      // oxlint-disable-next-line typescript/no-base-to-string -- Preserve JavaScript coercion in the diagnostic for invalid values, including symbols and objects.
      throw new Error(`command entry has invalid family '${String(family)}'`)
    }
    if (entry.server !== undefined) {
      throw new Error(`builtin entry '${entry.name}' cannot have a server`)
    }
    if (entry.target !== undefined) {
      if (typeof entry.target !== 'string' || entry.target.length === 0) {
        throw new Error(`builtin entry '${entry.name}' target must be a non-empty string`)
      }
      targetLayer(entry.target)
    }
  } else {
    if (typeof entry.target !== 'string' || entry.target.length === 0) {
      throw new Error('command entry target must be a non-empty string')
    }
    targetLayer(entry.target)
    if (
      entry.server !== undefined &&
      (typeof entry.server !== 'string' || entry.server.length === 0)
    ) {
      throw new Error(`command entry '${entry.name}' server must be a non-empty string`)
    }
  }
  if (typeof entry.name !== 'string' || entry.name.length === 0) {
    throw new Error('command entry name must be a non-empty string')
  }
  if (typeof entry.description !== 'string') {
    throw new Error(`command entry '${entry.name}' description must be a string`)
  }
  if (!isSchemaRecord(entry.schema)) {
    throw new Error(`command entry '${entry.name}' schema must be an object`)
  }
  if (
    entry.required !== undefined &&
    (!Array.isArray(entry.required) ||
      !entry.required.every((name) => typeof name === 'string' && name.length > 0))
  ) {
    throw new Error(`command entry '${entry.name}' required must be non-empty argument names`)
  }
}

function programName(command: string): string {
  const base = command.slice(command.lastIndexOf('/') + 1)
  if (base.length === 0) return TARGETCALL
  return (TARGETCALL_ALIASES as readonly string[]).includes(base) ? TARGETCALL : base
}

function uniqueViews(views: readonly CommandView[]): CommandView[] {
  return [...new Set(views)]
}

function success(stdout: string): CommandResult {
  return { stdout, stderr: '', exit_code: 0 }
}

/**
 * CLI-facing catalog of the MCP, LSP, and built-in tools visible to one shell.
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
  readonly #missingBuiltin?: (family: BuiltinFamily, verb: string) => Error | undefined

  constructor(
    entries: readonly CommandEntry[],
    resolveSchema?: SchemaResolver,
    initial?: MageHand,
    missingBuiltin?: (family: BuiltinFamily, verb: string) => Error | undefined,
  ) {
    this.#resolveSchema = resolveSchema
    this.#initial = initial
    this.#missingBuiltin = missingBuiltin
    const views: CommandView[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      validateEntry(entry)
      const family = entry.family
      const layer = entry.target === undefined ? undefined : targetLayer(entry.target)
      const identity =
        family !== undefined
          ? `builtin\0${family}\0${entry.target ?? ''}\0${entry.name}`
          : `${entry.server === undefined ? 'lsp' : 'mcp'}\0${entry.target}\0${entry.server ?? ''}\0${entry.name}`
      if (seen.has(identity)) continue
      seen.add(identity)
      if (family !== undefined) {
        views.push({
          entry,
          kind: 'builtin',
          ...(layer === undefined ? {} : { layer }),
          aliases: [],
        })
        continue
      }
      if (entry.server !== undefined) {
        const server = entry.server
        const fullName = `mcp__${layer}__${server}_${entry.name}`
        const shortName = `mcp__${server}_${entry.name}`
        views.push({
          entry,
          kind: 'mcp',
          layer: layer!,
          aliases: [fullName, shortName],
          fullName,
          shortName,
        })
        continue
      }
      const method = entry.name.startsWith('lsp_') ? entry.name.slice(4) : entry.name
      if (method.length === 0) {
        throw new Error(`command entry '${entry.name}' has an empty LSP method`)
      }
      const lspName = `lsp_${method}`
      views.push({
        entry,
        kind: 'lsp',
        layer: layer!,
        aliases: [lspName],
        lspName,
        method,
      })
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
            case 'reload':
              return this.#findReload(route.layer)
          }
          return this.#findBuiltin(route.family, route.verb, route.layer)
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
      const message = error instanceof Error ? error.message : String(error)
      const detail =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? `${error.code}: ${message}`
          : message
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
      ? "; use 'targetcall mcp <layer> <server> <tool>' or a full layered alias"
      : '; name the LSP tool through a single workspace'
    return new CommandUsageError(`ambiguous command '${name}': ${matches}${hint}`)
  }

  #resolveAlias(name: string): CommandView {
    const view = this.#chooseAlias(name)
    // The same spelling may be used as a PATH command or a targetcall subcommand.
    if (this.#initial && this.#initial.#aliasSet.has(name)) {
      const prior = this.#initial.#chooseAlias(name).entry
      const { target, server, name: tool } = view.entry
      if (prior.target !== target || prior.server !== server || prior.name !== tool)
        throw new CommandUsageError('Alias changed; select the intended layer with targetcall mcp')
    }
    return view
  }

  #chooseAlias(name: string): CommandView {
    if (!this.#aliasSet.has(name)) {
      throw new CommandUsageError(
        `unknown command '${name}'; run 'targetcall ls' to list available commands`,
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

  #findReload(layer: string): CommandView {
    if (layer !== 'ws' && layer !== 'node' && layer !== 'global') {
      throw new CommandUsageError(`invalid layer '${layer}'; expected ws, node, or global`)
    }
    const candidates = this.#views.filter(
      (view) => view.kind === 'builtin' && view.entry.family === 'reload' && view.layer === layer,
    )
    if (candidates.length === 0) {
      throw new CommandUsageError(`no reload is available at layer '${layer}' in this shell`)
    }
    if (candidates.length > 1) {
      const targets = candidates.map((view) => view.entry.target).join(', ')
      throw new CommandUsageError(`ambiguous reload at layer '${layer}': ${targets}`)
    }
    return candidates[0]
  }

  #findBuiltin(family: BuiltinFamily, verb: string, layer: string | undefined): CommandView {
    const candidates = this.#views.filter(
      (view) => view.kind === 'builtin' && view.entry.family === family && view.entry.name === verb,
    )
    if (layer !== undefined) {
      const exact = candidates.filter((view) => view.entry.target === layer)
      if (exact.length === 0) {
        throw new CommandUsageError(
          `no builtin '${family} ${verb}' is available at layer '${layer}'`,
        )
      }
      if (exact.length > 1) {
        throw new CommandUsageError(`ambiguous builtin '${family} ${verb}' at layer '${layer}'`)
      }
      return exact[0]
    }
    if (candidates.length === 0) {
      throw (
        this.#missingBuiltin?.(family, verb) ??
        new CommandUsageError(`no builtin '${family} ${verb}' is available`)
      )
    }
    if (candidates.length === 1) return candidates[0]
    const unlayered = candidates.filter((view) => view.entry.target === undefined)
    if (unlayered.length > 0) {
      throw new CommandUsageError(`ambiguous builtin '${family} ${verb}'; use --layer <target>`)
    }
    for (const candidateLayer of LAYER_ORDER) {
      const inLayer = candidates.filter((view) => view.layer === candidateLayer)
      if (inLayer.length === 1) return inLayer[0]
      if (inLayer.length > 1) {
        const targets = inLayer.map((view) => view.entry.target).join(', ')
        throw new CommandUsageError(
          `ambiguous builtin '${family} ${verb}' in the ${candidateLayer} layer: ${targets}; use --layer <target>`,
        )
      }
    }
    throw new CommandUsageError(`ambiguous builtin '${family} ${verb}'; use --layer <target>`)
  }
}
