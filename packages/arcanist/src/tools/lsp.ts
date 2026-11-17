import { CoreError } from '#arcanist/domain/errors'
import { FLAT_LSP_CAPABILITIES, READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector, selectorPropertyForActions } from '#arcanist/selection/schema'
import { optionalScope, requiredScope } from '#arcanist/tools/scope'

import type { ToolSpec } from '#arcanist/tools/spec'

interface LspArgs {
  readonly action?: 'list' | 'diagnostics' | 'definition' | 'references' | 'hover'
  readonly node?: string
  readonly workspace?: string
  readonly server?: string
  readonly path?: string
  readonly line?: number
  readonly column?: number
  readonly include_declaration?: boolean
  readonly selector?: readonly string[]
  readonly selector_profile?: 'item' | 'logical'
}

/** `lsp` lists servers, runs diagnostics, or navigates. */
export const lspTool: ToolSpec<LspArgs> = {
  name: 'lsp',
  description: 'List language servers, run diagnostics, or navigate. Navigation needs line/column.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'diagnostics', 'definition', 'references', 'hover'],
        description: 'Defaults to list',
      },
      node: { type: 'string' },
      workspace: { type: 'string' },
      server: { type: 'string' },
      path: { type: 'string' },
      line: { type: 'integer', minimum: 1 },
      column: { type: 'integer', minimum: 1 },
      include_declaration: { type: 'boolean' },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['lsp.list'],
        READ_CAPABILITIES['lsp.diagnostics'],
        READ_CAPABILITIES['lsp.definition'],
        READ_CAPABILITIES['lsp.references'],
        READ_CAPABILITIES['lsp.hover'],
      ]),
      selector_profile: {
        type: 'string',
        enum: ['item', 'logical'],
        description:
          'Defaults to item. logical is accepted by diagnostics, definition, and hover; their selector then counts logical/folded lines and supports raw.',
      },
    },
  },
  async execute(args, ctx) {
    const action = args.action ?? 'list'
    const item =
      action === 'list'
        ? READ_CAPABILITIES['lsp.list']
        : action === 'diagnostics'
          ? READ_CAPABILITIES['lsp.diagnostics']
          : action === 'definition'
            ? READ_CAPABILITIES['lsp.definition']
            : action === 'references'
              ? READ_CAPABILITIES['lsp.references']
              : READ_CAPABILITIES['lsp.hover']
    const logical =
      action === 'diagnostics' || action === 'definition' || action === 'hover'
        ? FLAT_LSP_CAPABILITIES[`lsp.${action}`]
        : undefined
    if (args.selector_profile === 'logical') {
      if (logical === undefined) {
        throw new CoreError('bad_frame', `${action} accepts the item selector profile only`, {
          reason: 'selector_unsupported',
          field: 'selector_profile',
          kind: 'selector_profile',
          profile: 'logical',
          action: `lsp.${action}`,
          accepted: ['item'],
        })
      }
      assertSelector(logical, args.selector)
    } else {
      assertSelector(item, args.selector)
    }
    if (action === 'list') return ctx.lsp.list(optionalScope(args, ctx), args.selector)

    const scope = requiredScope(args, ctx)
    if (args.path === undefined) {
      throw new CoreError('path_invalid', `${action} needs a path`)
    }
    if (action !== 'diagnostics' && (args.line === undefined || args.column === undefined)) {
      throw new CoreError('path_invalid', `${action} needs line and column`)
    }

    return ctx.lsp.query(scope, action, {
      server: args.server,
      path: args.path,
      line: args.line,
      column: args.column,
      includeDeclaration: args.include_declaration,
      selector: args.selector,
      selectorProfile: args.selector_profile,
    })
  },
}
