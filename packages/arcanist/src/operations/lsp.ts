import { CoreError } from '#arcanist/domain/errors'
import {
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStrings,
  requiredNumber,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Scope } from '#arcanist/domain/scope'
import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { LspInput } from '#arcanist/sources/types'
import type { Operation, OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/** The Pkl timeout bounds, in seconds: validation supplies the contract default on omission. */
const MIN_TIMEOUT_SECONDS = 5
const MAX_TIMEOUT_SECONDS = 300

/**
 * The call's selector, after the action's rules accepted it.
 *
 * The contract schema carries the selector property but not its coordinate
 * rules, so the operation is still the place that applies them — the same check
 * the source relies on.
 */
function selectorOf(
  args: ValidatedArgs,
  capability: ReadCapability,
): readonly string[] | undefined {
  const selector = optionalStrings(args, 'selector')
  assertSelector(capability, selector)
  return selector
}

/**
 * The one workspace a flat LSP tool may address.
 *
 * Target authorization already refused global/node spellings for these
 * contracts; this keeps a direct call from reaching the source without a
 * workspace, so no request is ever sent for one.
 */
function lspScope(ctx: OperationContext): Scope {
  const scope = operationScope(ctx)
  if (scope.workspace === undefined) {
    throw new CoreError(
      'target_required',
      'LSP needs a workspace; pass ws:<name> or set a default workspace target',
    )
  }
  return scope
}

/**
 * The call's validated timeout as an RPC deadline.
 *
 * The pipeline enforces the same 5–300 bound and supplies the contract default
 * only when the caller omitted `timeout`; explicit values arrive unchanged. A
 * direct call is checked here so a missing or unbounded budget cannot silently
 * become the default request deadline. The wire takes milliseconds.
 */
function deadlineMsOf(args: ValidatedArgs): number {
  const seconds = requiredNumber(args, 'timeout')
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_TIMEOUT_SECONDS ||
    seconds > MAX_TIMEOUT_SECONDS
  ) {
    throw new CoreError(
      'bad_frame',
      `timeout must be a whole number of seconds between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}; the smallest valid value is ${MIN_TIMEOUT_SECONDS}`,
      {
        reason: 'invalid_arguments',
        field: 'timeout',
        minimum: MIN_TIMEOUT_SECONDS,
        maximum: MAX_TIMEOUT_SECONDS,
      },
    )
  }
  return seconds * 1000
}

/**
 * A position in the `line` + (`column` | `symbol`) form these actions share.
 *
 * A symbol travels to the node unresolved: it reads the line and selects the
 * `#N` occurrence itself, so the host never has to invent a column.
 */
function positionOf(
  args: ValidatedArgs,
  action: string,
): { readonly line: number; readonly column?: number; readonly symbol?: string } {
  const line = requiredNumber(args, 'line')
  const column = optionalNumber(args, 'column')
  const symbol = optionalString(args, 'symbol')
  if (column === undefined && symbol === undefined) {
    throw new CoreError('path_invalid', `${action} needs line and column or symbol`)
  }
  return {
    line,
    ...(column === undefined ? {} : { column }),
    ...(symbol === undefined ? {} : { symbol }),
  }
}

/** `lsp.list`: the language servers configured for the target workspace. */
export const lspList: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.list'])
  return ctx.lsp.list(lspScope(ctx), selector, deadlineMsOf(args))
}

/** `lsp.status`: lifecycle and indexing state for every configured server. */
export const lspStatus: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.status'])
  const input: LspInput = {
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'status', input)
}

/** `lsp.capabilities`: the `initialize` answer of every matching server. */
export const lspCapabilities: Operation = async (args, ctx) => {
  const path = optionalString(args, 'path')
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.capabilities'])
  const input: LspInput = {
    ...(path === undefined ? {} : { path }),
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'capabilities', input)
}

/** `lsp.diagnostics`: one file's diagnostics from the servers that serve it. */
export const lspDiagnostics: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.diagnostics'])
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'diagnostics', input)
}

/** One navigation action that takes `line` plus `column` or `symbol`. */
function navigation(action: 'definition' | 'implementation' | 'type_definition'): Operation {
  return async (args, ctx) => {
    const selector = selectorOf(args, READ_CAPABILITIES[`lsp.${action}`])
    // Only `lsp_type_definition` declares `server`; the other two contracts do not.
    const server = action === 'type_definition' ? optionalString(args, 'server') : undefined
    const input: LspInput = {
      path: requiredString(args, 'path'),
      ...positionOf(args, action),
      ...(server === undefined ? {} : { server }),
      ...(selector === undefined ? {} : { selector }),
      deadlineMs: deadlineMsOf(args),
    }
    return ctx.lsp.query(lspScope(ctx), action, input)
  }
}

/**
 * `lsp.definition`: the declarations at one position.
 *
 * The contract offers `symbol` in place of `column`; that form crosses to the
 * node's resolver unchanged.
 */
export const lspDefinition = navigation('definition')

/** `lsp.implementation`: the implementations at one position. */
export const lspImplementation = navigation('implementation')

/** `lsp.type_definition`: the type declarations at one position. */
export const lspTypeDefinition = navigation('type_definition')

/**
 * `lsp.references`: every reference to the symbol at one position.
 *
 * The contract's required pair is line and column; a symbol form is still
 * accepted by the native resolver and forwarded when a caller has one.
 */
export const lspReferences: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.references'])
  const server = optionalString(args, 'server')
  const includeDeclaration = optionalBoolean(args, 'include_declaration')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...positionOf(args, 'references'),
    ...(server === undefined ? {} : { server }),
    ...(includeDeclaration === undefined ? {} : { includeDeclaration }),
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'references', input)
}

/** `lsp.hover`: the hover documentation at one position. */
export const lspHover: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.hover'])
  const input: LspInput = {
    path: requiredString(args, 'path'),
    line: requiredNumber(args, 'line'),
    column: requiredNumber(args, 'column'),
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'hover', input)
}

/** `lsp.symbols`: document symbols, or a workspace search with path `*`. */
export const lspSymbols: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.symbols'])
  const server = optionalString(args, 'server')
  const query = optionalString(args, 'query')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...(server === undefined ? {} : { server }),
    ...(query === undefined ? {} : { query }),
    ...(selector === undefined ? {} : { selector }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'symbols', input)
}

/** `lsp.code_actions`: the actions at one position, optionally applying one. */
export const lspCodeActions: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.code_actions'])
  const query = optionalString(args, 'query')
  const apply = optionalBoolean(args, 'apply')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...positionOf(args, 'code_actions'),
    ...(query === undefined ? {} : { query }),
    ...(apply === undefined ? {} : { apply }),
    ...(selector === undefined ? {} : { selector }),
    ...(ctx.program === undefined ? {} : { programBytes: ctx.program.maxBytes }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'code_actions', input)
}

/** `lsp.rename`: one workspace edit, applied or previewed. */
export const lspRename: Operation = async (args, ctx) => {
  const apply = optionalBoolean(args, 'apply')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...positionOf(args, 'rename'),
    newName: requiredString(args, 'new_name'),
    ...(apply === undefined ? {} : { apply }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'rename', input)
}

/** `lsp.rename_file`: move one file and rewrite its importers. */
export const lspRenameFile: Operation = async (args, ctx) => {
  const apply = optionalBoolean(args, 'apply')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    newName: requiredString(args, 'new_name'),
    ...(apply === undefined ? {} : { apply }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'rename_file', input)
}

/** Parse the contract's JSON payload string; a malformed body never reaches a node. */
function payloadOf(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new CoreError('bad_frame', 'payload must be valid JSON', {
      reason: 'invalid_arguments',
      field: 'payload',
    })
  }
}

/**
 * `lsp.request`: one raw LSP method.
 *
 * A JSON `payload` is parsed here and sent as the method's parameters. Without
 * one the node builds them from `path`/`line`/`column`/`symbol`; this layer only
 * forwards those fields and never fabricates a result.
 */
export const lspRequest: Operation = async (args, ctx) => {
  const payload = optionalString(args, 'payload')
  const path = optionalString(args, 'path')
  const line = optionalNumber(args, 'line')
  const column = optionalNumber(args, 'column')
  const symbol = optionalString(args, 'symbol')
  const input: LspInput = {
    method: requiredString(args, 'query'),
    ...(payload === undefined ? {} : { payload: payloadOf(payload) }),
    ...(path === undefined ? {} : { path }),
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
    ...(symbol === undefined ? {} : { symbol }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'request', input)
}

/**
 * `lsp.reload`: reconcile one server, or every server with `*`/omitted.
 *
 * The timeout is the caller's wait budget (or the contract default on omission), not a cancellation token:
 * an expiry (and a concurrent `lsp_reload_in_progress`) surfaces as the node's
 * own error, so a timed-out call is never rendered as a completed reload.
 */
export const lspReload: Operation = async (args, ctx) => {
  const server = optionalString(args, 'server')
  const input: LspInput = {
    ...(server === undefined ? {} : { server }),
    deadlineMs: deadlineMsOf(args),
  }
  return ctx.lsp.query(lspScope(ctx), 'reload', input)
}

/** The flat LSP adapters, keyed by the contract adapter names that select them. */
export const lspOperations: OperationTable = {
  'lsp.list': lspList,
  'lsp.status': lspStatus,
  'lsp.capabilities': lspCapabilities,
  'lsp.diagnostics': lspDiagnostics,
  'lsp.definition': lspDefinition,
  'lsp.implementation': lspImplementation,
  'lsp.type_definition': lspTypeDefinition,
  'lsp.references': lspReferences,
  'lsp.hover': lspHover,
  'lsp.symbols': lspSymbols,
  'lsp.code_actions': lspCodeActions,
  'lsp.rename': lspRename,
  'lsp.rename_file': lspRenameFile,
  'lsp.request': lspRequest,
  'lsp.reload': lspReload,
}
