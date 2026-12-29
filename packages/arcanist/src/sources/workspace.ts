import { describeError, METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS } from 'sigil'

import { formatTarget } from '#arcanist/domain/target'
import { withPendingConfig } from '#arcanist/render/config-changes'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { summaryOf } from '#arcanist/runtime/bindings'
import { readWorkspaceCatalog } from '#arcanist/selection/core'

import type { ReadPage, WorkspaceInfo, WorkspaceStatusResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { BindingPort, RpcPort, WorkspaceSummary } from '#arcanist/ports/types'
import type { WorkspaceSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/** The copyable target for one workspace alias. */
function workspaceTarget(name: string): string {
  return formatTarget({ kind: 'workspace', workspace: name })
}

function summaryValue(workspace: WorkspaceSummary, addressable = true): Record<string, Json> {
  return {
    target: addressable ? workspaceTarget(workspace.name) : null,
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
function render(workspace: WorkspaceSummary, addressable = true): string {
  const services = [
    workspace.mcp === undefined || workspace.mcp.length === 0
      ? undefined
      : `mcp [${workspace.mcp.join(', ')}]`,
    workspace.lsp === undefined || workspace.lsp.length === 0
      ? undefined
      : `lsp [${workspace.lsp.join(', ')}]`,
  ].filter((part) => part !== undefined)
  const suffix = services.length === 0 ? '' : ` ${services.join(' ')}`
  const target = addressable ? workspaceTarget(workspace.name) : 'none'
  return `target=${target} node=${workspace.node} workspace=${workspace.name} path=${workspace.path} (${workspace.status}) lifecycle=${workspace.lifecycle} holders=${workspace.holderCount}${suffix}`
}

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
            source: info.environment.source,
            direnv: info.environment.direnv,
            status: info.environment.status,
          },
        }),
  }
}

/** One JSON record, or nothing when the value is not an object. */
function recordOf(value: Json): Record<string, Json> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/**
 * The successful open's receipt when the post-start observation failed.
 *
 * The bind succeeded and this Agent's lease is held; only the state read did
 * not answer. The answer keeps the identity and lease facts the open reported
 * and drops the status it recorded before the start pass, because that snapshot
 * is not current. The body says the open succeeded and the current status was
 * not obtained; no running or degraded state is invented.
 */
export function unobservedOpen(
  node: string,
  workspace: string,
  opened: Produced,
  error: unknown,
  addressable = true,
): Produced {
  const value = recordOf(opened.value)
  const target = addressable ? workspaceTarget(workspace) : 'none'
  const line = [`target=${target}`, `node=${node}`, `workspace=${workspace}`]
  let kept = opened.value
  if (value !== undefined) {
    const path = value['path']
    const lifecycle = value['lifecycle']
    const holders = value['holder_count']
    const mcp = value['mcp']
    const lsp = value['lsp']
    if (typeof path === 'string') line.push(`path=${path}`)
    if (typeof lifecycle === 'string') line.push(`lifecycle=${lifecycle}`)
    if (typeof holders === 'number') line.push(`holders=${holders}`)
    if (Array.isArray(mcp)) {
      const names = mcp.filter((entry): entry is string => typeof entry === 'string')
      if (names.length > 0) line.push(`mcp [${names.join(', ')}]`)
    }
    if (Array.isArray(lsp)) {
      const names = lsp.filter((entry): entry is string => typeof entry === 'string')
      if (names.length > 0) line.push(`lsp [${names.join(', ')}]`)
    }
    const rest: Record<string, Json> = {
      ...value,
      target: addressable ? workspaceTarget(workspace) : null,
    }
    delete rest['status']
    kept = rest
  }
  return {
    value: kept,
    text: `${line.join(' ')}\nopen succeeded; current status was not obtained: ${describeError(error)}`,
    ...(opened.parts === undefined ? {} : { parts: opened.parts }),
    ...(opened.advisories === undefined ? {} : { advisories: opened.advisories }),
  }
}

/** Workspace aliases and lifecycle over the binding port plus workspace RPCs. */
export function workspaceSource(rpc: RpcPort, bindings: BindingPort): WorkspaceSource {
  return {
    async list(node, selector, filter) {
      // The bindings already gathered every node's complete answer; only the
      // permission predicate narrows it, and it runs before rendering so a
      // denied alias is neither counted nor described.
      const rows = await bindings.list(node, filter?.node)
      const visible =
        filter === undefined
          ? rows
          : rows.filter((workspace) => filter.workspace(workspace.node, workspace.name))
      const { page, indices } = readWorkspaceCatalog(visible, selector)
      // A node-scoped listing continues on the same node; an unscoped one keeps
      // the target out of the hint, exactly as the call itself did.
      const params = node === undefined ? {} : { target: formatTarget({ kind: 'node', node }) }
      return textProduced(
        {
          workspaces: indices.map((index) => summaryValue(visible[index])),
          total: visible.length,
          ...pageFields(page),
        },
        pageText(page, continuation(page, 'ws_ls', params)),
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
    async observe(node, name, addressable) {
      // No view and no selector: the node overlays the live service statuses on
      // this registration and derives the aggregate. The receipt keeps the
      // one-line shape `open` answers, with those observed facts.
      const info = await rpc.request<WorkspaceInfo>(node, METHOD_WORKSPACE_STATUS, { name })
      const workspace = summaryOf(node, info)
      return textProduced(summaryValue(workspace, addressable), render(workspace, addressable))
    },
    async status(node, name, selector = []) {
      const { page, ...info } = await rpc.request<WorkspaceStatusResult & { page: ReadPage }>(
        node,
        METHOD_WORKSPACE_STATUS,
        { name, selector },
      )
      const next =
        page.next_selector === undefined
          ? ''
          : `\n\nnext: ws_stat { target: ${JSON.stringify(`ws:${name}`)}, selector: ${JSON.stringify(page.next_selector)} }`
      const { text, ...pagination } = page
      return textProduced(
        {
          ...identityOf(node, info),
          lsp: info.lsp,
          mcp: info.mcp,
          ...(info.pending_config ? { pending_config: info.pending_config } : {}),
          ...pagination,
        },
        withPendingConfig(`${text || '(empty page)'}${next}`, `ws:${name}`, info),
      )
    },
  }
}
