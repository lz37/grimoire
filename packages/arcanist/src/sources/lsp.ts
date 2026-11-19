import {
  METHOD_LSP_CAPABILITIES,
  METHOD_LSP_CODE_ACTIONS,
  METHOD_LSP_DEFINITION,
  METHOD_LSP_DIAGNOSTICS,
  METHOD_LSP_HOVER,
  METHOD_LSP_IMPLEMENTATION,
  METHOD_LSP_REFERENCES,
  METHOD_LSP_RELOAD,
  METHOD_LSP_RENAME,
  METHOD_LSP_RENAME_FILE,
  METHOD_LSP_REQUEST,
  METHOD_LSP_STATUS,
  METHOD_LSP_SYMBOLS,
  METHOD_LSP_TYPE_DEFINITION,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'

import type { WorkspaceStatusResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { LspInput, LspOp, LspSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/** The wire method one flat LSP operation sends. */
const METHOD_BY_LSP_OP: Readonly<Record<LspOp, string>> = {
  diagnostics: METHOD_LSP_DIAGNOSTICS,
  definition: METHOD_LSP_DEFINITION,
  implementation: METHOD_LSP_IMPLEMENTATION,
  type_definition: METHOD_LSP_TYPE_DEFINITION,
  references: METHOD_LSP_REFERENCES,
  hover: METHOD_LSP_HOVER,
  symbols: METHOD_LSP_SYMBOLS,
  code_actions: METHOD_LSP_CODE_ACTIONS,
  rename: METHOD_LSP_RENAME,
  rename_file: METHOD_LSP_RENAME_FILE,
  request: METHOD_LSP_REQUEST,
  status: METHOD_LSP_STATUS,
  capabilities: METHOD_LSP_CAPABILITIES,
  reload: METHOD_LSP_RELOAD,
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

/** The continuation hint naming the public tool that reads on. */
function nextNote(
  tool: string,
  next: unknown,
  workspace: string,
  deadlineMs: number | undefined,
  params: Record<string, unknown> = {},
): string {
  if (!Array.isArray(next)) return ''
  const fields = Object.entries({
    target: `ws:${workspace}`,
    ...params,
    timeout: deadlineMs === undefined ? undefined : deadlineMs / 1_000,
    selector: next,
  })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ')
  return `\nnext: ${tool} { ${fields} }`
}

function renderProgress(value: unknown): string {
  const progress = recordOf(value)
  const kind = textOf(progress?.kind) ?? '?'
  const title = textOf(progress?.title)
  const message = textOf(progress?.message)
  const percentage = countOf(progress?.percentage)
  const head = title === undefined ? kind : `${kind} ${title}`
  const parts = [
    ...(message === undefined ? [] : [message]),
    ...(percentage === undefined ? [] : [`${percentage}%`]),
  ]
  return parts.length === 0 ? head : `${head}: ${parts.join(' ')}`
}

function renderEdits(value: unknown): string {
  const files = arrayOf(value).map((file) => {
    const row = recordOf(file)
    return `${textOf(row?.path) ?? '?'} (${arrayOf(row?.edits).length} edits)`
  })
  return files.length === 0 ? 'edits: none' : `edits: ${files.join(', ')}`
}

function renderOperations(value: unknown): string {
  const operations = arrayOf(value).map((operation) => {
    const row = recordOf(operation)
    const to = textOf(row?.to)
    return `${textOf(row?.kind) ?? '?'} ${textOf(row?.path) ?? '?'}${to === undefined ? '' : ` -> ${to}`}`
  })
  return operations.length === 0 ? '' : `; operations: ${operations.join(', ')}`
}

/**
 * The one page a read action answers with.
 *
 * Every read action — diagnostics, the four navigations, hover and symbols —
 * returns the rendered Markdown document, never a second structured listing, so
 * a node answer without it is a broken peer rather than an older shape to
 * support.
 */
function renderPage(result: unknown, op: LspOp): string {
  const page = recordOf(recordOf(result)?.page)
  if (page === undefined) {
    throw new CoreError('upstream_error', `the node answered lsp_${op} without a page`, {
      reason: 'invalid_response',
      field: 'page',
      tool: `lsp_${op}`,
    })
  }
  return textOf(page.text) ?? ''
}

function renderCodeActions(result: unknown): string {
  const page = renderPage(result, 'code_actions')
  const applied = recordOf(recordOf(result)?.applied)
  if (applied === undefined) return page
  const error = recordOf(applied.error)
  const outcome = applied.applied === true ? 'applied' : 'not applied'
  return `${page}\n${textOf(applied.server) ?? '?'} "${textOf(applied.title) ?? '?'}": ${outcome}${error === undefined ? '' : ` — ${textOf(error.message) ?? 'error'}`} ${renderEdits(applied.edits)}${renderOperations(applied.operations)}`
}

function renderRename(result: unknown): string {
  const row = recordOf(result)
  const error = recordOf(row?.error)
  const apply = row?.apply === true
  const outcome = apply
    ? row?.applied === true
      ? 'applied'
      : 'not applied'
    : 'preview (not applied)'
  return [
    `rename ${textOf(row?.path) ?? '?'} -> ${textOf(row?.new_name) ?? '?'}: ${outcome}${error === undefined ? '' : ` — ${textOf(error.message) ?? 'error'}`}`,
    `${renderEdits(row?.edits)}${renderOperations(row?.operations)}`,
  ].join('\n')
}

function renderRenameFile(result: unknown): string {
  const row = recordOf(result)
  const error = recordOf(row?.error)
  const apply = row?.apply === true
  const outcome = apply ? (row?.moved === true ? 'moved' : 'not moved') : 'preview (not moved)'
  return [
    `move ${textOf(row?.from) ?? '?'} -> ${textOf(row?.to) ?? '?'}: ${outcome}${error === undefined ? '' : ` — ${textOf(error.message) ?? 'error'}`}`,
    `${renderEdits(row?.edits)}${renderOperations(row?.operations)}`,
  ].join('\n')
}

function renderStatus(result: unknown): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const indexing = arrayOf(row?.indexing).map(renderProgress)
        return `${textOf(row?.server) ?? '?'} (${textOf(row?.status) ?? '?'}) ${row?.initialized === true ? 'initialized' : 'not initialized'}${indexing.length === 0 ? '' : ` indexing: ${indexing.join(', ')}`}`
      })
      .join('\n') || '(no language servers)'
  )
}

function renderCapabilities(result: unknown): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const capabilities = row?.capabilities
        return `${textOf(row?.server) ?? '?'} (${row?.initialized === true ? 'initialized' : 'not initialized'}): ${capabilities === undefined ? '{}' : JSON.stringify(capabilities)}`
      })
      .join('\n') || '(no language servers)'
  )
}

function renderReload(result: unknown): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const error = recordOf(row?.error)
        return `${textOf(row?.server) ?? '?'} (${textOf(row?.status) ?? '?'})${error === undefined ? '' : `: ${textOf(error.message) ?? 'error'}`}`
      })
      .join('\n') || '(no language servers)'
  )
}

/**
 * Render one native answer; the value always stays the wire's own result.
 */
function renderResult(result: unknown, op: LspOp): string {
  switch (op) {
    case 'diagnostics':
    case 'definition':
    case 'implementation':
    case 'type_definition':
    case 'references':
    case 'hover':
    case 'symbols':
      return renderPage(result, op)
    case 'code_actions':
      return renderCodeActions(result)
    case 'rename':
      return renderRename(result)
    case 'rename_file':
      return renderRenameFile(result)
    case 'request':
      return JSON.stringify(recordOf(result)?.result ?? null, null, 2)
    case 'status':
      return renderStatus(result)
    case 'capabilities':
      return renderCapabilities(result)
    case 'reload':
      return renderReload(result)
  }
}

/**
 * The exact wire parameters one operation sends.
 *
 * Position fields cross as the same 1-based character pair the contracts
 * document: the node reads the document and converts to LSP's UTF-16
 * coordinates, so decrementing here would address a different character.
 * `column` and `symbol` stay alternatives because the node resolves both, and
 * `selector` always counts the lines of the one rendered document.
 */
function paramsOf(op: LspOp, workspace: string, input: LspInput): Record<string, unknown> {
  const base = { workspace }
  switch (op) {
    case 'status':
      return base
    case 'reload':
      return { ...base, ...(input.server === undefined ? {} : { server: input.server }) }
    case 'capabilities':
      return { ...base, ...(input.path === undefined ? {} : { path: input.path }) }
    case 'symbols':
      return {
        ...base,
        path: input.path,
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
    case 'request':
      return {
        ...base,
        method: input.method,
        ...(input.payload === undefined ? {} : { payload: input.payload }),
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.line === undefined ? {} : { line: input.line }),
        ...(input.column === undefined ? {} : { column: input.column }),
        ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
        ...(input.query === undefined ? {} : { query: input.query }),
      }
    case 'rename_file':
      return {
        ...base,
        path: input.path,
        new_name: input.newName,
        ...(input.apply === undefined ? {} : { apply: input.apply }),
      }
    case 'rename':
      return {
        ...base,
        path: input.path,
        line: input.line,
        ...(input.column === undefined ? {} : { column: input.column }),
        ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
        new_name: input.newName,
        ...(input.apply === undefined ? {} : { apply: input.apply }),
      }
    case 'code_actions':
      return {
        ...base,
        path: input.path,
        line: input.line,
        ...(input.column === undefined ? {} : { column: input.column }),
        ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.apply === undefined ? {} : { apply: input.apply }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
    case 'diagnostics':
      return {
        ...base,
        path: input.path,
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
    case 'definition':
    case 'implementation':
    case 'type_definition':
    case 'references':
    case 'hover':
      return {
        ...base,
        path: input.path,
        line: input.line,
        ...(input.column === undefined ? {} : { column: input.column }),
        ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(op === 'references' && input.includeDeclaration !== undefined
          ? { include_declaration: input.includeDeclaration }
          : {}),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
  }
}

/** Language servers for one workspace. */
export function lspSource(rpc: RpcPort): LspSource {
  return {
    async list(scope: Scope | undefined, selector, deadlineMs): Promise<Produced> {
      if (scope?.workspace === undefined) {
        throw new CoreError(
          'target_required',
          'LSP needs a workspace target; pass target: "ws:<workspace>" or set a default target',
        )
      }
      // The `lsp` view is the node's own rendered table of the servers it
      // manages, paged by the shared core, so the listing is the same document
      // `lsp_stat` would describe rather than a host-side rearrangement of it.
      const params = { name: scope.workspace, view: 'lsp', selector: selector ?? [] }
      const status =
        deadlineMs === undefined
          ? await rpc.request<WorkspaceStatusResult>(scope.node, METHOD_WORKSPACE_STATUS, params)
          : await rpc.request<WorkspaceStatusResult>(scope.node, METHOD_WORKSPACE_STATUS, params, {
              deadlineMs,
            })
      const page = status.page
      if (page === undefined) {
        throw new CoreError('upstream_error', 'the node answered workspace.status without a page', {
          reason: 'invalid_response',
          field: 'page',
          tool: 'lsp_ls',
        })
      }
      const text = `${page.text}${nextNote('lsp_ls', page.next_selector, scope.workspace, deadlineMs)}`
      return textProduced(status, text)
    },

    async query(scope, op: LspOp, input: LspInput): Promise<Produced> {
      if (scope.workspace === undefined) {
        throw new CoreError('target_required', 'LSP needs a workspace')
      }
      const method = METHOD_BY_LSP_OP[op]
      const params = paramsOf(op, scope.workspace, input)
      const result =
        input.deadlineMs === undefined
          ? await rpc.request<unknown>(scope.node, method, params)
          : await rpc.request<unknown>(scope.node, method, params, {
              deadlineMs: input.deadlineMs,
            })
      const text = renderResult(result, op)
      const next = recordOf(recordOf(result)?.page)?.next_selector
      if (!Array.isArray(next)) return textProduced(result as Json, text)

      const { workspace: _workspace, selector: _selector, ...replay } = params
      if (op === 'code_actions') {
        // Following a list page must not reapply the previous action.
        delete replay.apply
        delete replay.query
      }
      const note = nextNote(`lsp_${op}`, next, scope.workspace, input.deadlineMs, replay)
      return textProduced(result as Json, `${text}${note}`)
    },
  }
}
