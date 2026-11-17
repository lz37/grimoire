import { METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS } from 'sigil'

import { textProduced } from '#arcanist/render/text'
import { summaryOf } from '#arcanist/runtime/bindings'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'

import type { WorkspaceInfo } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { BindingPort, RpcPort, WorkspaceSummary } from '#arcanist/ports/types'
import type { ItemPage } from '#arcanist/selection/items'
import type { WorkspaceSource } from '#arcanist/sources/types'

function summaryValue(workspace: WorkspaceSummary): Record<string, Json> {
  return {
    node: workspace.node,
    name: workspace.name,
    path: workspace.path,
    status: workspace.status,
    lifecycle: workspace.lifecycle,
    holder_count: workspace.holderCount,
    ...(workspace.mcp === undefined ? {} : { mcp: [...workspace.mcp] }),
    ...(workspace.lsp === undefined ? {} : { lsp: [...workspace.lsp] }),
  }
}

/**
 * One workspace as one line.
 *
 * The configured MCP and language servers are part of the answer, not decoration:
 * `open` is where a model learns that this workspace has anything to offer at
 * all, and `mcp`/`lsp` both need the alias before they can be asked. A workspace
 * with neither keeps the shorter line. The lease state travels with every line:
 * a closing workspace is still visible so its late cleanup can be retried.
 */
function render(workspace: WorkspaceSummary): string {
  const services = [
    workspace.mcp === undefined || workspace.mcp.length === 0
      ? undefined
      : `mcp [${workspace.mcp.join(', ')}]`,
    workspace.lsp === undefined || workspace.lsp.length === 0
      ? undefined
      : `lsp [${workspace.lsp.join(', ')}]`,
  ].filter((part) => part !== undefined)
  const suffix = services.length === 0 ? '' : ` ${services.join(' ')}`
  return `node=${workspace.node} workspace=${workspace.name} path=${workspace.path} (${workspace.status}) lifecycle=${workspace.lifecycle} holders=${workspace.holderCount}${suffix}`
}

/** One row of the combined service list `ws_stat` pages. */
interface WorkspaceServiceRow {
  readonly kind: 'lsp' | 'mcp'
  readonly server: string
  readonly status: string
}

/**
 * Identity, path, overall status, lease state and environment: never part of
 * the page.
 *
 * The environment keeps both halves the node reported, so a paged service list
 * still tells the caller whether direnv actually ran. The lease state is here
 * for the same reason: a closing workspace can still be listed and retried
 * without the page moving under its `next_selector`.
 */
function identityOf(node: string, info: WorkspaceInfo): Record<string, Json> {
  return {
    node,
    name: info.name,
    path: info.path,
    status: info.status,
    lifecycle: info.lifecycle ?? 'open',
    holder_count: info.holder_count ?? 0,
    ...(info.environment === undefined
      ? {}
      : {
          environment: {
            direnv: info.environment.direnv,
            status: info.environment.status,
          },
        }),
  }
}

/**
 * The one stable service order.
 *
 * Kind first, then server, both by code point: the same workspace always pages
 * the same list, and an LSP and an MCP server that share a name stay distinct
 * because `kind` is part of the sort key.
 */
function servicesOf(info: WorkspaceInfo): WorkspaceServiceRow[] {
  const rows: WorkspaceServiceRow[] = [
    ...info.lsp.map((service) => ({
      kind: 'lsp' as const,
      server: service.server,
      status: service.status,
    })),
    ...info.mcp.map((service) => ({
      kind: 'mcp' as const,
      server: service.server,
      status: service.status,
    })),
  ]
  return rows.toSorted((left, right) => {
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
    return left.server < right.server ? -1 : left.server > right.server ? 1 : 0
  })
}

/** Identity line, the service page, and the same call continued. */
function renderStatus(
  node: string,
  info: WorkspaceInfo,
  page: ItemPage<WorkspaceServiceRow>,
): string {
  const environment =
    info.environment === undefined ? '' : ` environment=direnv:${info.environment.status}`
  const lease = ` lifecycle=${info.lifecycle ?? 'open'} holders=${info.holder_count ?? 0}`
  const head = `node=${node} workspace=${info.name} path=${info.path} (${info.status})${lease}${environment}`
  const body =
    page.total === 0
      ? '(no services)'
      : page.items.map((row) => `${row.kind} ${row.server} ${row.status}`).join('\n') ||
        '(empty page)'
  const text = `${head}\n${body}`
  if (page.nextSelector === undefined) return text
  return `${text}\nnext: workspace { action: "status", node: ${JSON.stringify(node)}, name: ${JSON.stringify(info.name)}, selector: ${JSON.stringify(page.nextSelector)} }`
}

/** Workspace aliases and lifecycle over the binding port plus workspace RPCs. */
export function workspaceSource(rpc: RpcPort, bindings: BindingPort): WorkspaceSource {
  return {
    async list(node, selector, filter) {
      const rows = await bindings.list(node, filter?.node)
      const visible =
        filter === undefined
          ? rows
          : rows.filter((workspace) => filter.workspace(workspace.node, workspace.name))
      const page = readItems(visible, selector, READ_CAPABILITIES['workspace.list'])
      const text = page.items.map(render).join('\n') || '(no workspaces)'
      const notes =
        page.nextSelector === undefined
          ? text
          : `${text}\nnext: workspace { selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          workspaces: page.items.map(summaryValue),
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        notes,
      )
    },
    async open(node, path, name, options = {}) {
      const workspace = await bindings.bind(node, path, name, options)
      return textProduced(summaryValue(workspace), render(workspace))
    },
    async close(node, name, options) {
      // The node's answer is the receipt: a successful close reports the
      // registration it stopped admitting (`lifecycle: closing`, no holders).
      const workspace = await bindings.unbind(node, name, options)
      return textProduced(
        { ...summaryValue(workspace), closed: true },
        `closed ${node}/${name} (lifecycle=${workspace.lifecycle})`,
      )
    },
    async reload(node, name) {
      const raw = await rpc.request<WorkspaceInfo>(node, METHOD_WORKSPACE_RELOAD, { name })
      const workspace = summaryOf(node, raw)
      return textProduced(summaryValue(workspace), render(workspace))
    },
    async status(node, name, selector) {
      const raw = await rpc.request<WorkspaceInfo>(node, METHOD_WORKSPACE_STATUS, { name })
      // An absent selector is the legacy whole answer — the split `mcp`/`lsp`
      // name lists. A selector array is the merged service page, even when it is
      // empty, so the flat call's omitted selector gets the default first page.
      if (selector === undefined) {
        const workspace = summaryOf(node, raw)
        return textProduced(summaryValue(workspace), render(workspace))
      }
      // The wire keeps its split `lsp[]`/`mcp[]`; only this projection merges
      // them, so the node's request and answer shape are unchanged.
      const page = readItems(servicesOf(raw), selector, READ_CAPABILITIES['workspace.status'])
      const identity = identityOf(node, raw)
      return textProduced(
        {
          ...identity,
          services: page.items.map((row) => ({
            kind: row.kind,
            server: row.server,
            status: row.status,
          })),
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        renderStatus(node, raw, page),
      )
    },
  }
}
