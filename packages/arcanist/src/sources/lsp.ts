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
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { LspInput, LspOp, LspSource, ToolSurface } from '#arcanist/sources/types'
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

/**
 * The continuation hint the legacy grouped tool already prints.
 *
 * Kept verbatim for the actions that tool still serves; the flat-only actions
 * print their own tool name below, because a grouped spelling would name an
 * action it does not have.
 */
function nextNote(
  action: 'diagnostics' | 'definition' | 'references',
  server: string,
  next: unknown,
): string {
  return Array.isArray(next)
    ? `\nnext: lsp { action: "${action}", server: ${JSON.stringify(server)}, selector: ${JSON.stringify(next)} }`
    : ''
}

/** The continuation hint for an action only the flat surface declares. */
function flatNextNote(tool: string, server: string | undefined, next: unknown): string {
  if (!Array.isArray(next)) return ''
  const owner = server === undefined ? '' : `server: ${JSON.stringify(server)}, `
  return `\nnext: ${tool} { ${owner}selector: ${JSON.stringify(next)} }`
}

/** A grouped logical-page continuation; P10 has not exposed the flat tools yet. */
function groupedPageNextNote(action: LspOp, next: unknown): string {
  return Array.isArray(next)
    ? `\nnext: lsp { action: "${action}", selector: ${JSON.stringify(next)}, selector_profile: "logical" }`
    : ''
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

function renderDiagnostics(result: unknown, surface: ToolSurface): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const name = textOf(row?.server) ?? '?'
        const error = recordOf(row?.error)
        if (error !== undefined) return `${name}: ${textOf(error.message) ?? 'error'}`
        const items = arrayOf(row?.diagnostics)
        const lines = items.map((item) => {
          const diagnostic = recordOf(item)
          const message = textOf(diagnostic?.message) ?? ''
          const range = recordOf(diagnostic?.range)
          const start = recordOf(range?.start)
          const line = countOf(start?.line)
          return `${line === undefined ? '' : `${line + 1}: `}${message}`
        })
        const note =
          surface === 'flat'
            ? flatNextNote('lsp_diagnostics', name, row?.next_selector)
            : nextNote('diagnostics', name, row?.next_selector)
        return `${name}: ${lines.join('; ') || 'ok'}${note}`
      })
      .join('\n') || '(no diagnostics)'
  )
}

function renderLocations(
  result: unknown,
  op: 'definition' | 'implementation' | 'type_definition' | 'references',
  surface: ToolSurface,
): string {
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
        const note =
          surface === 'flat'
            ? flatNextNote(`lsp_${op}`, name, row?.next_selector)
            : op === 'definition' || op === 'references'
              ? nextNote(op, name, row?.next_selector)
              : flatNextNote(`lsp_${op}`, name, row?.next_selector)
        return `${name}: ${locations.join(', ') || '(none)'}${note}`
      })
      .join('\n') || '(no locations)'
  )
}

function renderSymbols(result: unknown): string {
  const servers = arrayOf(recordOf(result)?.servers)
  return (
    servers
      .map((server) => {
        const row = recordOf(server)
        const name = textOf(row?.server) ?? '?'
        const error = recordOf(row?.error)
        if (error !== undefined) return `${name}: ${textOf(error.message) ?? 'error'}`
        const symbols = arrayOf(row?.symbols).map((symbol) => {
          const item = recordOf(symbol)
          const container = textOf(item?.container)
          return `${textOf(item?.name) ?? '?'} [${countOf(item?.kind) ?? '?'}] ${textOf(item?.path) ?? '?'}:${countOf(item?.line) ?? '?'}:${countOf(item?.column) ?? '?'}${container === undefined ? '' : ` in ${container}`}`
        })
        return `${name}: ${symbols.join(', ') || '(no symbols)'}${flatNextNote('lsp_symbols', name, row?.next_selector)}`
      })
      .join('\n') || '(no symbols)'
  )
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
 * The native logical text page, when the node answered in logical mode.
 *
 * One whole-answer page, never per server: its text is already the
 * deterministic rendering, and `page.next_selector` continues the same
 * logical/folded grammar. Item-mode answers omit `page` and keep their
 * structured server rows.
 */
function renderPage(result: unknown, op: LspOp, surface: ToolSurface): string | undefined {
  const page = recordOf(recordOf(result)?.page)
  if (page === undefined) return undefined
  const text = textOf(page.text) ?? ''
  const note =
    surface === 'flat'
      ? flatNextNote(`lsp_${op}`, undefined, page.next_selector)
      : groupedPageNextNote(op, page.next_selector)
  return `${text || '(empty page)'}${note}`
}

function renderCodeActions(result: unknown): string {
  const page = renderPage(result, 'code_actions', 'flat')
  const lines =
    page === undefined
      ? arrayOf(recordOf(result)?.servers).map((server) => {
          const row = recordOf(server)
          const name = textOf(row?.server) ?? '?'
          const error = recordOf(row?.error)
          if (error !== undefined) return `${name}: ${textOf(error.message) ?? 'error'}`
          const actions = arrayOf(row?.actions).map((action) => {
            const item = recordOf(action)
            const kind = textOf(item?.kind)
            const command = textOf(item?.command)
            const disabled = textOf(item?.disabled)
            const notes = [
              ...(item?.has_edit === true ? ['edit'] : []),
              ...(command === undefined ? [] : [`command ${command}`]),
              ...(disabled === undefined ? [] : [`disabled: ${disabled}`]),
            ]
            return `${textOf(item?.title) ?? '?'}${kind === undefined ? '' : ` [${kind}]`}${notes.length === 0 ? '' : ` (${notes.join('; ')})`}`
          })
          return `${name}: ${actions.join(', ') || '(no actions)'}${flatNextNote('lsp_code_actions', undefined, row?.next_selector)}`
        })
      : [page]
  const applied = recordOf(recordOf(result)?.applied)
  if (applied !== undefined) {
    const error = recordOf(applied.error)
    const outcome = applied.applied === true ? 'applied' : 'not applied'
    lines.push(
      `${textOf(applied.server) ?? '?'} "${textOf(applied.title) ?? '?'}": ${outcome}${error === undefined ? '' : ` — ${textOf(error.message) ?? 'error'}`} ${renderEdits(applied.edits)}${renderOperations(applied.operations)}`,
    )
  }
  return lines.join('\n') || '(no code actions)'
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
function renderResult(result: unknown, op: LspOp, surface: ToolSurface): string {
  switch (op) {
    case 'diagnostics':
      return renderPage(result, op, surface) ?? renderDiagnostics(result, surface)
    case 'definition':
    case 'implementation':
    case 'type_definition':
    case 'references':
      return renderPage(result, op, surface) ?? renderLocations(result, op, surface)
    case 'hover':
      return renderPage(result, op, surface) ?? JSON.stringify(result, null, 2)
    case 'symbols':
      return renderSymbols(result)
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
 * The optional page discriminator, sent only by the five logical flat actions.
 *
 * Absent means the node's legacy item page; every item action omits it rather
 * than sending `"item"`, so the legacy and grouped paths keep their exact wire.
 */
function profileParam(profile: LspInput['selectorProfile']): {
  readonly selector_profile?: 'item' | 'logical'
} {
  return profile === undefined ? {} : { selector_profile: profile }
}

/**
 * The exact wire parameters one operation sends.
 *
 * Position fields cross as the same 1-based character pair the contracts
 * document: the node reads the document and converts to LSP's UTF-16
 * coordinates, so decrementing here would address a different character.
 * `column` and `symbol` stay alternatives because the node resolves both.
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
        ...profileParam(input.selectorProfile),
      }
    case 'diagnostics':
      return {
        ...base,
        path: input.path,
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
        ...profileParam(input.selectorProfile),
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
        ...(op === 'type_definition' || op === 'references'
          ? {}
          : profileParam(input.selectorProfile)),
      }
  }
}

/** Language servers for one workspace. */
export function lspSource(rpc: RpcPort): LspSource {
  return {
    async list(
      scope: Scope | undefined,
      selector,
      deadlineMs,
      surface: ToolSurface = 'grouped',
    ): Promise<Produced> {
      if (scope?.workspace === undefined) {
        throw new CoreError(
          'target_required',
          'LSP needs a workspace; pass node/workspace or set anchor',
        )
      }
      const params = { name: scope.workspace }
      const status =
        deadlineMs === undefined
          ? await rpc.request<LspServices>(scope.node, METHOD_WORKSPACE_STATUS, params)
          : await rpc.request<LspServices>(scope.node, METHOD_WORKSPACE_STATUS, params, {
              deadlineMs,
            })
      const rows = status.lsp ?? []
      const page = readItems(rows, selector, READ_CAPABILITIES['lsp.list'])
      const text = page.items.map((row) => `${row.server} (${row.status ?? 'unknown'})`).join('\n')
      const continuation =
        surface === 'flat'
          ? flatNextNote('lsp_ls', undefined, page.nextSelector)
          : Array.isArray(page.nextSelector)
            ? `\nnext: lsp { action: "list", selector: ${JSON.stringify(page.nextSelector)} }`
            : ''
      const notes = `${text || '(no language servers)'}${continuation}`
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

    async query(
      scope,
      op: LspOp,
      input: LspInput,
      surface: ToolSurface = 'grouped',
    ): Promise<Produced> {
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
      return textProduced(result as Json, renderResult(result, op, surface))
    },
  }
}
