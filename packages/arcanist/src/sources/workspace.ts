import type { Json } from '#arcanist/domain/errors'
import type { BindingPort, RpcPort, WorkspaceSummary } from '#arcanist/ports/types'
import { textOutcome } from '#arcanist/render/text'
import type { WorkspaceSource } from '#arcanist/sources/types'

function summaryValue(workspace: WorkspaceSummary): Json {
  return {
    node: workspace.node,
    name: workspace.name,
    path: workspace.path,
    status: workspace.status,
    ...(workspace.mcp === undefined ? {} : { mcp: [...workspace.mcp] }),
    ...(workspace.lsp === undefined ? {} : { lsp: [...workspace.lsp] }),
  }
}

function render(workspace: WorkspaceSummary): string {
  return `${workspace.node}/${workspace.name} → ${workspace.path} (${workspace.status})`
}

/** Workspace aliases and lifecycle over the binding port plus workspace RPCs. */
export function workspaceSource(rpc: RpcPort, bindings: BindingPort): WorkspaceSource {
  return {
    async list(node) {
      const rows = await bindings.list(node)
      return textOutcome(
        { workspaces: rows.map(summaryValue) },
        rows.map(render).join('\n') || '(no workspaces)',
      )
    },
    async open(node, path, name) {
      const workspace = await bindings.bind(node, path, name)
      return textOutcome(summaryValue(workspace), render(workspace))
    },
    async close(node, name) {
      await bindings.unbind(node, name)
      return textOutcome({ node, name, closed: true }, `closed ${node}/${name}`)
    },
    async reload(node, name) {
      const raw = await rpc.request<WorkspaceSummary>(node, 'workspace.reload', { name })
      return textOutcome(summaryValue(raw), render(raw))
    },
    async status(node, name) {
      const raw = await rpc.request<WorkspaceSummary>(node, 'workspace.status', { name })
      return textOutcome(summaryValue(raw), render(raw))
    },
  }
}
