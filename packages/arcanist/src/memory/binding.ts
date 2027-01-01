import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { isSigilError, METHOD_WORKSPACE_IDENTITY } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'

import type { WorkspaceIdentityResult } from 'sigil'

import type { MemoryBinding } from '#arcanist/ports/memory'
import type { RpcPort } from '#arcanist/ports/types'

export interface ProjectBinding {
  readonly node: string
  readonly path: string
  readonly project: string
  readonly remote?: string
  readonly confirmation?: string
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

interface Identity {
  readonly space: string
  /** Physical origin of any deferred work, not a grant. */
  readonly binding: string
  readonly nodeId?: string
  readonly check?: () => void
}

interface ProjectMapping {
  readonly entry: ProjectBinding
  generation: number
}

function veto(mapping: ProjectMapping): never {
  mapping.generation++
  return unavailable()
}

/** Configuration grants a mapping. A candidate from Git can only veto it. */
export class ProjectBindings {
  readonly #ports: BindingPorts
  readonly #directory: string
  readonly #projects = new Map<string, ProjectMapping>()
  readonly #machines?: ReadonlyMap<string, string>
  #db?: DatabaseSync

  constructor(
    ports: BindingPorts,
    directory: string,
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
    this.#directory = directory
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
      this.#projects.set(key, { entry, generation: 0 })
    }
  }

  candidate({ target, root, nodeId, registration }: MemoryBinding): boolean {
    if (target.kind === 'global') return true
    if (
      !nodeId ||
      (this.#machines && !this.#machines.has(nodeId)) ||
      !this.#ports.isNodeOnline(nodeId)
    )
      return false
    if (target.kind === 'node') return true
    return !!registration && this.#projects.has(JSON.stringify([target.node, root]))
  }

  #pins(): DatabaseSync {
    if (this.#db) return this.#db
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(this.#directory, 'bindings.sqlite'), { timeout: 500 })
    db.exec(
      'CREATE TABLE IF NOT EXISTS pins (approval TEXT PRIMARY KEY, physical TEXT NOT NULL) STRICT',
    )
    this.#db = db
    return db
  }

  async resolve(
    route: MemoryBinding,
    agentId: string,
    signal: AbortSignal,
    check: () => void,
  ): Promise<Identity> {
    check()
    const { target, nodeId, registration, root } = route
    if (target.kind === 'global') return { space: 'global', binding: 'global' }
    if (!nodeId || !this.#ports.isNodeOnline(nodeId)) return unavailable()
    const machine = this.#machines ? this.#machines.get(nodeId) : nodeId
    if (!machine) return unavailable()
    if (target.kind === 'node')
      return { space: `node:${machine}`, binding: nodeId, nodeId: machine }
    const mapping = this.#projects.get(JSON.stringify([target.node, root]))
    if (!mapping || !registration) return unavailable()
    const { entry, generation } = mapping
    const checkIdentity = () => {
      if (mapping.generation !== generation) unavailable()
    }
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
      .catch((error: unknown) => {
        check()
        checkIdentity()
        // Only a reply contradicting this mapping is evidence, not a failed transport.
        if (
          isSigilError(error) &&
          error.delivery === 'answered' &&
          error.code === 'precondition_failed' &&
          isRecord(error.data) &&
          error.data.reason === 'directory_changed'
        )
          return veto(mapping)
        return unavailable()
      })
    check()
    checkIdentity()
    if (typeof observed?.directory !== 'string' || !observed.directory.trim()) return unavailable()
    if (observed.ambiguous || observed.remote !== entry.remote) return veto(mapping)
    const approval = JSON.stringify([
      entry.node,
      root,
      entry.project,
      entry.remote,
      entry.confirmation,
    ])
    const physical = JSON.stringify([nodeId, observed.directory])
    // A new registration may still be the same directory. A new physical identity
    // at the same path requires a different operator-supplied confirmation.
    const pins = this.#pins()
    let pinned = pins.prepare('SELECT physical FROM pins WHERE approval = ?').get(approval)
    if (!pinned) {
      pins.prepare('INSERT OR IGNORE INTO pins VALUES (?, ?)').run(approval, physical)
      pinned = pins.prepare('SELECT physical FROM pins WHERE approval = ?').get(approval)
    }
    if (pinned?.physical !== physical) return veto(mapping)
    return {
      space: `project:${entry.project}`,
      binding: JSON.stringify([target.workspace, approval, physical]),
      nodeId: machine,
      check: checkIdentity,
    }
  }

  close(): void {
    this.#db?.close()
  }
}
