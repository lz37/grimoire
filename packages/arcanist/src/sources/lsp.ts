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
import { withPendingConfig } from '#arcanist/render/config-changes'
import { pageText, textProduced } from '#arcanist/render/text'
import { placeTarget, storedHint, storedPreview, storedReceipt } from '#arcanist/sources/result'
import { receiptHistory } from '#arcanist/tools/history'
import { withProgram } from '#arcanist/tools/produced'

import type { LspRequestResult, WorkspaceStatusResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { RpcPort } from '#arcanist/ports/types'
import type { RegisterResult } from '#arcanist/sources/result'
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
    timeout_ms: deadlineMs,
    selector: next,
  })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ')
  return `\nnext: ${tool} { ${fields} }`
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
function renderResult(result: unknown, op: Exclude<LspOp, 'request'>): string {
  switch (op) {
    case 'status':
    case 'capabilities':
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
      return { ...base, ...(input.selector === undefined ? {} : { selector: input.selector }) }
    case 'reload':
      return {
        ...base,
        ...(input.server === undefined ? {} : { server: input.server }),
        ...(input.deadlineMs === undefined ? {} : { timeout_ms: input.deadlineMs }),
      }
    case 'capabilities':
      return {
        ...base,
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
      }
    case 'symbols':
      return {
        ...base,
        ...(input.facts === true ? { facts: true } : {}),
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
        ...(input.programBytes === undefined ? {} : { program_bytes: input.programBytes }),
      }
    case 'diagnostics':
      return {
        ...base,
        ...(input.facts === true ? { facts: true } : {}),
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
        ...(input.facts === true ? { facts: true } : {}),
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

/**
 * The largest delay `setTimeout` accepts.
 *
 * A larger deadline would overflow into an immediate timer, so the transport
 * deadline below is clamped to it rather than handed a number no timer can hold.
 */
const MAX_TIMER_MILLISECONDS = 2_147_483_647

/**
 * Extra transport budget one reload request gets beyond its native wait.
 *
 * The caller's timeout is a wait budget: the node answers `timeout` with
 * `lsp_reload_in_progress` while the accepted reload continues. The request
 * deadline must outlive that wait, or this side's own timer expires first and
 * the model sees a bare transport timeout instead of the node's structured
 * answer. The reserve bounds one round trip and stays fixed: a slow link must
 * not extend the wait the caller asked for.
 */
const LSP_RELOAD_DEADLINE_HEADROOM_MS = 5_000

/** Language servers for one workspace. */
export function lspSource(rpc: RpcPort, register?: RegisterResult): LspSource {
  return {
    async list(scope: Scope | undefined, selector, deadlineMs): Promise<Produced> {
      if (scope?.workspace === undefined) {
        throw new CoreError(
          'target_required',
          'LSP needs a workspace target; pass target: "ws:<workspace>" or set a default target',
        )
      }
      // The node pages its brief server table. Detailed progress is a separate
      // live document read by lsp_stat.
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
      const { workspace } = scope
      if (workspace === undefined) {
        throw new CoreError('target_required', 'LSP needs a workspace')
      }
      const method = METHOD_BY_LSP_OP[op]
      const params = paramsOf(op, workspace, input)
      // The reload wait crosses as its own field and the transport deadline
      // carries headroom over it, so the node's structured timeout is what
      // reaches the model. The call's own cancellation still ends this request.
      const deadlineMs =
        input.deadlineMs === undefined
          ? undefined
          : op === 'reload'
            ? Math.min(input.deadlineMs + LSP_RELOAD_DEADLINE_HEADROOM_MS, MAX_TIMER_MILLISECONDS)
            : input.deadlineMs
      const response =
        deadlineMs === undefined
          ? await rpc.request<object>(scope.node, method, params)
          : await rpc.request<object>(scope.node, method, params, { deadlineMs })
      if (op === 'request') {
        const { result_id: id, ...payload } = response as LspRequestResult
        const { page, server, method: requested } = payload
        const target = placeTarget(scope)
        const value = payload as Json
        const pageComplete = page.next_selector === undefined && !page.truncated
        if (id === undefined) {
          const history = receiptHistory(undefined, pageComplete)
          return {
            value,
            text: page.text,
            execution: { target, server, method: requested },
            ...(history === undefined ? {} : { history }),
          }
        }
        const label = page.next_selector === undefined ? 'stored' : 'next'
        const receipt = storedReceipt(
          register,
          scope,
          id,
          {
            bytes: payload.result_bytes ?? 0,
            lines: payload.result_lines ?? page.total_lines,
            closed: true,
            createdMs:
              payload.result_created_s === undefined ? undefined : payload.result_created_s * 1000,
          },
          page.next_selector ?? [],
        )
        const history = receiptHistory(receipt, receipt.stored !== undefined && pageComplete)
        return {
          value,
          text: pageText(
            { text: storedPreview(page.text, receipt, 'first-page') },
            storedHint(receipt, `${label}: `),
          ),
          execution: { target, server, method: requested, ...receipt },
          ...(history === undefined ? {} : { history }),
        }
      }

      return withProgram(response, (result) => {
        const body = renderResult(result, op)
        const text =
          op === 'status' ? withPendingConfig(body, `ws:${scope.workspace}`, result) : body
        const next = recordOf(recordOf(result)?.page)?.next_selector
        if (!Array.isArray(next)) return textProduced(result as Json, text)

        const { workspace: _workspace, selector: _selector, facts: _facts, ...replay } = params
        if (op === 'code_actions') {
          // Following a list page must not reapply the previous action.
          delete replay.apply
          delete replay.query
        }
        const tool = op === 'status' ? 'lsp_stat' : `lsp_${op}`
        const note = nextNote(tool, next, workspace, input.deadlineMs, replay)
        return textProduced(result as Json, `${text}${note}`)
      })
    },
  }
}
