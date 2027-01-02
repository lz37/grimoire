import { projectSpace } from 'legendlore'
import { METHOD_WORKSPACE_IDENTITY } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'

import type { WorkspaceIdentityResult } from 'sigil'

import type { MemoryBinding } from '#arcanist/ports/memory'
import type { RpcPort } from '#arcanist/ports/types'

/** Optional trusted override for one workspace root. */
export interface ProjectBinding {
  readonly node: string
  readonly path: string
  readonly project: string
}

export interface BindingPorts {
  readonly rpc: RpcPort
  isNodeOnline(nodeId: string): boolean
}

export function unavailable(): never {
  throw new CoreError('target_denied', 'No confirmed memory space for this target.', {
    reason: 'memory_unavailable',
  })
}

export interface ResolvedMemoryIdentity {
  readonly space: string
  /** Physical origin of any deferred work, not a grant. */
  readonly binding: string
  readonly nodeId?: string
}

/** Resolve authorized workspace targets to canonical semantic tags. */
export class ProjectBindings {
  readonly #ports: BindingPorts
  readonly #projects = new Map<string, ProjectBinding>()
  readonly #machines?: ReadonlyMap<string, string>

  constructor(
    ports: BindingPorts,
    projects: readonly ProjectBinding[],
    machines?: Readonly<Record<string, string>>,
  ) {
    this.#ports = ports
    if (machines) {
      const entries = Object.entries(machines)
      if (
        entries.some(([id, name]) => !id.trim() || !name.trim()) ||
        new Set(Object.values(machines)).size !== entries.length
      ) {
        throw new CoreError(
          'scope_invalid',
          'Memory machine IDs and logical names must be nonempty and unique.',
        )
      }
      this.#machines = new Map(entries)
    }
    for (const entry of projects) {
      const key = JSON.stringify([entry.node, entry.path])
      if (
        !entry.project.trim() ||
        !entry.node.trim() ||
        !entry.path.trim() ||
        this.#projects.has(key)
      ) {
        throw new CoreError(
          'scope_invalid',
          'Memory requires one non-empty project binding per node and canonical root.',
        )
      }
      this.#projects.set(key, entry)
    }
  }

  candidate({ target, root, nodeId, registration }: MemoryBinding): boolean {
    if (target.kind === 'global') return true
    if (!nodeId || !this.#ports.isNodeOnline(nodeId)) return false
    if (target.kind === 'node') return true
    return Boolean(registration && root)
  }

  async resolve(
    route: MemoryBinding,
    agentId: string,
    signal: AbortSignal,
    check: () => void,
  ): Promise<ResolvedMemoryIdentity> {
    check()
    const { target, nodeId, registration, root } = route
    if (target.kind === 'global') return { space: 'global', binding: 'global' }
    if (!nodeId || !this.#ports.isNodeOnline(nodeId)) return unavailable()
    const machine = this.#machines?.get(nodeId) ?? nodeId
    if (target.kind === 'node')
      return { space: `node:${machine}`, binding: nodeId, nodeId: machine }
    if (!registration || !root) return unavailable()
    const observed = await this.#ports.rpc
      .request<WorkspaceIdentityResult>(
        target.node,
        METHOD_WORKSPACE_IDENTITY,
        { name: target.workspace },
        {
          agent: agentId,
          binding: { node_id: nodeId, workspace: target.workspace, registration },
          signal,
          deadlineMs: 1500,
        },
      )
      .catch(() => {
        check()
        return unavailable()
      })
    check()
    if (typeof observed?.directory !== 'string' || !observed.directory.trim()) {
      return unavailable()
    }
    const override = this.#projects.get(JSON.stringify([target.node, root]))
    if (override === undefined && observed.ambiguous === true) return unavailable()
    const remote =
      typeof observed.remote === 'string' && observed.remote.trim() ? observed.remote : undefined
    const explicit = override?.project.trim()
    const space =
      explicit === undefined
        ? projectSpace(machine, root, remote)
        : explicit.startsWith('project:')
          ? explicit
          : `project:${explicit}`
    return {
      space,
      binding: JSON.stringify([target.workspace, space, nodeId, observed.directory]),
      nodeId: machine,
    }
  }
}
