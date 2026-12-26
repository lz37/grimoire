import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { assertTargetAllowed, evaluateTarget } from '#arcanist/domain/permissions'

import type { MemoryBinding } from '#arcanist/ports/memory'
import type { WorkspaceCatalog, WorkspaceCatalogEntry } from '#arcanist/runtime/bindings'
import type { RuntimePorts } from '#arcanist/runtime/types'

export function memoryUnavailable(): CoreError {
  return new CoreError('precondition_failed', 'memory is unavailable on this host', {
    reason: 'memory_unavailable',
  })
}

export function memoryTargets(
  ports: RuntimePorts,
  catalog: WorkspaceCatalog,
  agentId: string,
): MemoryBinding[] {
  const access = ports.access.get(agentId)
  if (
    access === undefined ||
    access.permissions.allow?.length === 0 ||
    ports.memory === undefined
  ) {
    return []
  }

  const { permissions } = access
  const targets: MemoryBinding[] = []
  const global = { kind: 'global' } as const
  if (evaluateTarget(permissions, global) === 'allow') targets.push({ target: global })
  for (const node of ports.registry.aliases?.() ?? []) {
    const target = { kind: 'node', node } as const
    if (evaluateTarget(permissions, target) !== 'allow') continue
    const nodeId = ports.registry.nodeId(node)
    if (nodeId !== undefined) targets.push({ target, nodeId })
  }

  // Even a duplicate on a node the caller cannot address makes that name ambiguous.
  const workspaces = new Map<string, WorkspaceCatalogEntry | undefined>()
  for (const row of catalog.list()) {
    workspaces.set(row.name, workspaces.has(row.name) ? undefined : row)
  }
  for (const row of workspaces.values()) {
    if (!row?.registration || !row.path || ports.registry.nodeId(row.node) !== row.nodeId) continue
    const target = { kind: 'workspace', node: row.node, workspace: row.name } as const
    if (evaluateTarget(permissions, target, row.node) === 'allow') {
      targets.push({ target, nodeId: row.nodeId, root: row.path, registration: row.registration })
    }
  }
  return targets
}

/** Revalidate the captured binding without selecting a substitute. */
export function checkMemory(
  ports: RuntimePorts,
  catalog: WorkspaceCatalog,
  agentId: string,
  binding: MemoryBinding,
): void {
  const { permissions } = requireAgentAccess(ports.access.get(agentId), agentId)
  const { target, nodeId, root, registration } = binding
  assertTargetAllowed(permissions, target, target.kind === 'workspace' ? target.node : undefined)
  if (ports.memory === undefined) throw memoryUnavailable()
  if (target.kind === 'global') return
  if (nodeId !== undefined && ports.registry.nodeId(target.node) === nodeId) {
    if (target.kind === 'node') return
    const location = catalog.locate(target.workspace)
    if (
      root &&
      registration &&
      location.kind === 'unique' &&
      location.node === target.node &&
      location.nodeId === nodeId &&
      location.path === root &&
      location.registration === registration
    ) {
      return
    }
  }
  throw new CoreError(
    'precondition_failed',
    'memory target is unbound or changed; resolve it again',
    {
      reason: 'memory_binding_changed',
    },
  )
}
