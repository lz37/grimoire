/**
 * The workspace descriptor shape `res list` and `read res://ws` both speak.
 *
 * The node owns what a workspace is; this side only checks that an answer has
 * the shape the protocol declares, so a half-formed descriptor is an upstream
 * fault rather than a row rendered with missing fields. The projection carries
 * the copyable `res://ws/<node>/<name>` address, because that is the only
 * spelling every later action and every `res://fs/<node>/ws/...` file path is
 * built from, plus the node's canonical root, its lifecycle, and the names of
 * the servers its configuration lists.
 *
 * A single formatter is what keeps the tool and the read view from growing two
 * divergent JSON shapes for the same descriptor.
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { formatWorkspacePath, isWorkspaceName, type WorkspaceInfo } from 'sigil'
import { fail } from '#src/errors'

export type { WorkspaceInfo }

/**
 * Narrow one opaque node answer to a workspace descriptor.
 *
 * @param raw - the node's `WorkspaceInfo`.
 * @param node - node name, for the failure message.
 * @returns the validated descriptor.
 * @throws HarnessError `upstream_error` when the answer is not one.
 */
export function workspaceInfo(raw: unknown, node: string): WorkspaceInfo {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered a workspace request with ${detail}`)
  }
  function services(
    value: unknown,
  ): Array<{ server: string; status: 'stopped' | 'running' | 'degraded' }> {
    if (!Array.isArray(value)) malformed('no lsp/mcp array')
    const entries: unknown[] = value
    return entries.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        malformed('a malformed service')
      }
      const { server, status } = entry as Record<string, unknown>
      if (typeof server !== 'string' || server.length === 0) malformed('a service without a name')
      if (status !== 'stopped' && status !== 'running' && status !== 'degraded') {
        malformed('a service with an invalid status')
      }
      return { server, status }
    })
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    malformed('a non-object result')
  const { name, path, status, lsp, mcp, environment } = raw as Record<string, unknown>
  if (typeof name !== 'string' || !isWorkspaceName(name)) malformed('no valid workspace name')
  if (typeof path !== 'string' || path.length === 0) malformed('no workspace path')
  if (status !== 'stopped' && status !== 'running' && status !== 'degraded') {
    malformed('an invalid workspace status')
  }
  let resolvedEnvironment: WorkspaceInfo['environment']
  if (environment !== undefined) {
    if (typeof environment !== 'object' || environment === null || Array.isArray(environment)) {
      malformed('a malformed environment')
    }
    const { direnv, status: environmentStatus } = environment as Record<string, unknown>
    if (typeof direnv !== 'boolean') malformed('an environment without direnv')
    if (environmentStatus !== 'resolved' && environmentStatus !== 'skipped') {
      malformed('an invalid environment status')
    }
    resolvedEnvironment = { direnv, status: environmentStatus }
  }
  return {
    name,
    path,
    status,
    lsp: services(lsp),
    mcp: services(mcp),
    ...(resolvedEnvironment === undefined ? {} : { environment: resolvedEnvironment }),
  }
}

/**
 * Narrow one `workspace.list` answer.
 * @param raw - the node's `WorkspaceListResult`.
 * @param node - node name, for the failure message.
 * @returns every workspace the node reported, in its order.
 * @throws HarnessError `upstream_error` when the answer is not a list result.
 */
export function workspaceList(raw: unknown, node: string): WorkspaceInfo[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('upstream_error', `node ${node} answered workspace.list with a non-object result`)
  }
  const { workspaces } = raw as Record<string, unknown>
  if (!Array.isArray(workspaces)) {
    fail('upstream_error', `node ${node} answered workspace.list without a workspaces array`)
  }
  const entries: unknown[] = workspaces
  return entries.map((entry) => workspaceInfo(entry, node))
}

/**
 * Project one workspace into a lossless JSON value.
 *
 * It enumerates no tools and no schemas: the workspace's surface is what the
 * node reports, not what this side guesses.
 *
 * @param node - node name, for the address.
 * @param info - the validated descriptor.
 * @returns a lossless JSON value.
 */
export function jsonWorkspace(node: string, info: WorkspaceInfo): JsonValue {
  return {
    uri: formatWorkspacePath({ node, name: info.name }),
    name: info.name,
    path: info.path,
    status: info.status,
    lsp: info.lsp.map((service) => ({ server: service.server, status: service.status })),
    mcp: info.mcp.map((service) => ({ server: service.server, status: service.status })),
    ...(info.environment === undefined ? {} : { environment: info.environment }),
  }
}
