/**
 * Cross-workspace discovery for `mcp` and `lsp`.
 *
 * A scope-less listing is a question about the deployment, not a guess: it
 * enumerates the workspaces each online node last reported, reads each one with
 * bounded concurrency, and folds the rows into one table whose rows carry the
 * node and workspace a follow-up call must pass. A workspace that cannot answer
 * is one error row; the listing itself stays a success.
 */
import type { Json } from '#arcanist/domain/errors'
import { CoreError } from '#arcanist/domain/errors'
import type { BindingPort, RpcPort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { LspSource, McpSource } from '#arcanist/sources/types'
import { describeError, METHOD_WORKSPACE_STATUS } from 'sigil'
import type { WorkspaceInfo } from 'sigil'
import { lspSource } from '#arcanist/sources/lsp'
import { mcpSource } from '#arcanist/sources/mcp'

/** Default workspace and concurrency budgets for one fan-out. */
export const DEFAULT_FANOUT = {
  maxWorkspaces: 32,
  concurrency: 4,
} as const

/** The bounds one deployment may choose for a fan-out. */
export interface FanoutOptions {
  readonly maxWorkspaces: number
  readonly concurrency: number
}

/** One workspace a fan-out addresses. */
interface FanoutTarget {
  readonly node: string
  readonly workspace: string
}

/** The one row one workspace answered with, or why it could not answer. */
type FanoutAnswer<Row> =
  | { readonly target: FanoutTarget; readonly rows: readonly Row[] }
  | { readonly target: FanoutTarget; readonly error: string }

/** Run `work` over every item with bounded concurrency, preserving order. */
async function inChunks<Item, Result>(
  items: readonly Item[],
  options: FanoutOptions,
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = []
  for (let at = 0; at < items.length; at += options.concurrency) {
    results.push(...(await Promise.all(items.slice(at, at + options.concurrency).map(work))))
  }
  return results
}

/** The workspaces one scope-less listing covers, and how many there are. */
async function fanoutTargets(
  bindings: BindingPort,
  options: FanoutOptions,
): Promise<{ readonly targets: readonly FanoutTarget[]; readonly total: number }> {
  const rows = await bindings.list()
  return {
    targets: rows
      .slice(0, options.maxWorkspaces)
      .map((row) => ({ node: row.node, workspace: row.name })),
    total: rows.length,
  }
}

/** A record view of a JSON value. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The server rows one `mcp.list` value carries, narrowed to names. */
function mcpRows(value: Json): Array<{ readonly server: string; readonly toolNames: string[] }> {
  const servers = recordOf(value)?.['servers']
  if (!Array.isArray(servers)) return []
  return servers.flatMap((entry) => {
    const row = recordOf(entry)
    const server = row?.['server']
    if (typeof server !== 'string') return []
    const tools = Array.isArray(row?.['tools']) ? row['tools'] : []
    return [
      {
        server,
        toolNames: tools.flatMap((tool) => {
          const name = recordOf(tool)?.['name']
          return typeof name === 'string' ? [name] : []
        }),
      },
    ]
  })
}

/** MCP discovery, fanned out over every workspace when the call named none. */
export function mcpPort(
  rpc: RpcPort,
  bindings: BindingPort,
  options: FanoutOptions = DEFAULT_FANOUT,
): McpSource {
  const inner = mcpSource(rpc)
  return {
    ...inner,
    async list(scope, server, selector) {
      if (scope !== undefined) return inner.list(scope, server, selector)
      if (selector !== undefined) {
        throw new CoreError(
          'target_required',
          'mcp { action: "list" } with selector needs one workspace; pass node/workspace or set anchor',
        )
      }
      const { targets, total } = await fanoutTargets(bindings, options)
      const answers = await inChunks<
        FanoutTarget,
        FanoutAnswer<{ server: string; toolNames: string[] }>
      >(targets, options, async (target) => {
        try {
          const outcome = await inner.list(
            { node: target.node, workspace: target.workspace },
            server,
          )
          return { target, rows: mcpRows(outcome.value) }
        } catch (error) {
          return { target, error: describeError(error) }
        }
      })
      const servers: Json[] = []
      const errors: Json[] = []
      const lines: string[] = []
      for (const answer of answers) {
        const at = `node=${answer.target.node} workspace=${answer.target.workspace}`
        if ('error' in answer) {
          errors.push({ ...answer.target, error: answer.error })
          lines.push(`${at}: mcp.list failed — ${answer.error}`)
          continue
        }
        for (const row of answer.rows) {
          servers.push({ ...answer.target, server: row.server, tools: row.toolNames })
          lines.push(`${at} server=${row.server}: ${row.toolNames.join(', ') || '(no tools)'}`)
        }
      }
      if (total > options.maxWorkspaces) {
        lines.push(`(truncated; ${options.maxWorkspaces} of ${total} workspaces listed)`)
      }
      return textProduced(
        {
          total,
          truncated: total > options.maxWorkspaces,
          workspaces: targets.map((target) => ({ ...target })),
          servers,
          errors,
        },
        lines.join('\n') || '(no MCP servers)',
      )
    },
  }
}

/** LSP discovery, fanned out the same way. */
export function lspPort(
  rpc: RpcPort,
  bindings: BindingPort,
  options: FanoutOptions = DEFAULT_FANOUT,
): LspSource {
  const inner = lspSource(rpc)
  return {
    ...inner,
    async list(scope, selector) {
      if (scope !== undefined) return inner.list(scope, selector)
      if (selector !== undefined) {
        throw new CoreError(
          'target_required',
          'lsp { action: "list" } with selector needs one workspace; pass node/workspace or set anchor',
        )
      }
      const { targets, total } = await fanoutTargets(bindings, options)
      const answers = await inChunks<
        FanoutTarget,
        FanoutAnswer<{ server: string; status?: string }>
      >(targets, options, async (target) => {
        try {
          const info = await rpc.request<WorkspaceInfo>(target.node, METHOD_WORKSPACE_STATUS, {
            name: target.workspace,
          })
          return {
            target,
            rows: (Array.isArray(info?.lsp) ? info.lsp : []).map((service) => ({
              server: service.server,
              ...(service.status === undefined ? {} : { status: String(service.status) }),
            })),
          }
        } catch (error) {
          return { target, error: describeError(error) }
        }
      })
      const servers: Json[] = []
      const errors: Json[] = []
      const lines: string[] = []
      for (const answer of answers) {
        const at = `node=${answer.target.node} workspace=${answer.target.workspace}`
        if ('error' in answer) {
          errors.push({ ...answer.target, error: answer.error })
          lines.push(`${at}: workspace.status failed — ${answer.error}`)
          continue
        }
        for (const row of answer.rows) {
          servers.push({ ...answer.target, ...row })
          lines.push(`${at} server=${row.server} (${row.status ?? 'unknown'})`)
        }
      }
      if (total > options.maxWorkspaces) {
        lines.push(`(truncated; ${options.maxWorkspaces} of ${total} workspaces listed)`)
      }
      return textProduced(
        {
          total,
          truncated: total > options.maxWorkspaces,
          workspaces: targets.map((target) => ({ ...target })),
          servers,
          errors,
        },
        lines.join('\n') || '(no language servers)',
      )
    },
  }
}
