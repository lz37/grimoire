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

import type { ReadCapability } from '#arcanist/selection/capabilities'
import type { LspInput } from '#arcanist/sources/types'
import type { Operation, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * The call's selector, after the action's rules accepted it.
 *
 * The contract schema carries the selector property but not its coordinate
 * rules, so the operation is still the place that rejects `raw` on an item
 * action — the same check the grouped tool made before the source ran.
 */
function selectorOf(
  args: ValidatedArgs,
  capability: ReadCapability,
): readonly string[] | undefined {
  const selector = optionalStrings(args, 'selector')
  assertSelector(capability, selector)
  return selector
}

/** `lsp.list`: the language servers configured for the target workspace. */
export const lspList: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.list'])
  return ctx.lsp.list(operationScope(ctx), selector)
}

/** `lsp.diagnostics`: one file's diagnostics from the servers that serve it. */
export const lspDiagnostics: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.diagnostics'])
  const scope = operationScope(ctx)
  const input: LspInput = {
    path: requiredString(args, 'path'),
    ...(selector === undefined ? {} : { selector }),
  }
  return ctx.lsp.query(scope, 'diagnostics', input)
}

/**
 * `lsp.definition`: the declarations at one position.
 *
 * The contract also offers `symbol` in place of `column`, but the current port
 * navigates by position only: this operation refuses that form with the code
 * the grouped tool used for a missing column instead of pretending a symbol
 * lookup ran.
 */
export const lspDefinition: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.definition'])
  const scope = operationScope(ctx)
  const path = requiredString(args, 'path')
  const line = requiredNumber(args, 'line')
  const column = optionalNumber(args, 'column')
  if (column === undefined) {
    throw new CoreError('path_invalid', 'definition needs line and column')
  }
  const input: LspInput = {
    path,
    line,
    column,
    ...(selector === undefined ? {} : { selector }),
  }
  return ctx.lsp.query(scope, 'definition', input)
}

/** `lsp.references`: every reference to the symbol at one position. */
export const lspReferences: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.references'])
  const scope = operationScope(ctx)
  const server = optionalString(args, 'server')
  const includeDeclaration = optionalBoolean(args, 'include_declaration')
  const input: LspInput = {
    path: requiredString(args, 'path'),
    line: requiredNumber(args, 'line'),
    column: requiredNumber(args, 'column'),
    ...(server === undefined ? {} : { server }),
    ...(includeDeclaration === undefined ? {} : { includeDeclaration }),
    ...(selector === undefined ? {} : { selector }),
  }
  return ctx.lsp.query(scope, 'references', input)
}

/** `lsp.hover`: the hover documentation at one position. */
export const lspHover: Operation = async (args, ctx) => {
  const selector = selectorOf(args, READ_CAPABILITIES['lsp.hover'])
  const scope = operationScope(ctx)
  const input: LspInput = {
    path: requiredString(args, 'path'),
    line: requiredNumber(args, 'line'),
    column: requiredNumber(args, 'column'),
    ...(selector === undefined ? {} : { selector }),
  }
  return ctx.lsp.query(scope, 'hover', input)
}

/** The P3 LSP adapters, keyed by the contract adapter names that select them. */
export const lspOperations: OperationTable = {
  'lsp.list': lspList,
  'lsp.diagnostics': lspDiagnostics,
  'lsp.definition': lspDefinition,
  'lsp.references': lspReferences,
  'lsp.hover': lspHover,
}
