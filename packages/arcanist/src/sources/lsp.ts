import {
  METHOD_LSP_DEFINITION,
  METHOD_LSP_DIAGNOSTICS,
  METHOD_LSP_HOVER,
  METHOD_LSP_REFERENCES,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { LspInput, LspOp, LspSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/**
 * The `lsp` half of a `workspace.status` answer.
 *
 * Each row is a configured server and its state, spelled exactly as the wire
 * spells it (`server`, `status`); a projection that renamed the field would
 * report `undefined` where the model needs a server name.
 */
interface LspServices {
  readonly lsp?: readonly { readonly server: string; readonly status?: string }[]
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function nextNote(
  action: 'diagnostics' | 'definition' | 'references',
  server: string,
  next: unknown,
): string {
  return Array.isArray(next)
    ? `\nnext: lsp { action: "${action}", server: ${JSON.stringify(server)}, selector: ${JSON.stringify(next)} }`
    : ''
}

function renderDiagnostics(result: unknown): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const name = textOf(row?.server) ?? '?'
        const items = arrayOf(row?.diagnostics)
        const lines = items.map((item) => {
          const diagnostic = recordOf(item)
          const message = textOf(diagnostic?.message) ?? ''
          const range = recordOf(diagnostic?.range)
          const start = recordOf(range?.start)
          const line = countOf(start?.line)
          return `${line === undefined ? '' : `${line + 1}: `}${message}`
        })
        return `${name}: ${lines.join('; ') || 'ok'}${nextNote('diagnostics', name, row?.next_selector)}`
      })
      .join('\n') || '(no diagnostics)'
  )
}

function renderLocations(result: unknown, action: 'definition' | 'references'): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const name = textOf(row?.server) ?? '?'
        const error = recordOf(row?.error)
        if (error !== undefined) return `${name}: ${textOf(error.message) ?? 'error'}`
        const locations = arrayOf(row?.locations).map((location) => {
          const item = recordOf(location)
          return `${textOf(item?.path) ?? '?'}:${countOf(item?.line) ?? '?'}:${countOf(item?.column) ?? '?'}`
        })
        return `${name}: ${locations.join(', ') || '(none)'}${nextNote(action, name, row?.next_selector)}`
      })
      .join('\n') || '(no locations)'
  )
}

/** Language servers for one workspace. */
export function lspSource(rpc: RpcPort): LspSource {
  return {
    async list(scope: Scope | undefined, selector): Promise<Produced> {
      if (scope?.workspace === undefined) {
        throw new CoreError(
          'target_required',
          'LSP needs a workspace; pass node/workspace or set anchor',
        )
      }
      const status = await rpc.request<LspServices>(scope.node, METHOD_WORKSPACE_STATUS, {
        name: scope.workspace,
      })
      const rows = status.lsp ?? []
      const page = readItems(rows, selector, READ_CAPABILITIES['lsp.list'])
      const text = page.items.map((row) => `${row.server} (${row.status ?? 'unknown'})`).join('\n')
      const notes =
        page.nextSelector === undefined
          ? text || '(no language servers)'
          : `${text || '(no language servers)'}\nnext: lsp { action: "list", selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          servers: page.items.map((row) => ({
            server: row.server,
            ...(row.status === undefined ? {} : { status: row.status }),
          })),
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        notes,
      )
    },

    async query(scope, op: LspOp, input: LspInput): Promise<Produced> {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'LSP needs a workspace')
      }
      const method =
        op === 'diagnostics'
          ? METHOD_LSP_DIAGNOSTICS
          : op === 'definition'
            ? METHOD_LSP_DEFINITION
            : op === 'references'
              ? METHOD_LSP_REFERENCES
              : METHOD_LSP_HOVER
      // The wire takes the same 1-based character position this tool's schema
      // documents: the node is what converts it to the LSP's 0-based UTF-16
      // coordinates, and it needs to read the document to do that. Decrementing
      // here would ask the node about a line that does not exist.
      const params = {
        workspace: scope.workspace,
        path: input.path,
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(op === 'diagnostics' ? {} : { line: input.line ?? 1, column: input.column ?? 1 }),
        ...(op === 'references' ? { include_declaration: input.includeDeclaration ?? true } : {}),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
      const result = await rpc.request<unknown>(scope.node, method, params)
      return textProduced(
        result as Json,
        op === 'diagnostics'
          ? renderDiagnostics(result)
          : op === 'hover'
            ? JSON.stringify(result, null, 2)
            : renderLocations(result, op === 'definition' ? 'definition' : 'references'),
      )
    },
  }
}
