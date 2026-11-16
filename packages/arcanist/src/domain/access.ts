import { CoreError } from '#arcanist/domain/errors'

import type { Permissions } from '#arcanist/domain/permissions'
import type { Target } from '#arcanist/domain/target'

/** The immutable permissions and replaceable default captured for one Agent. */
export interface AgentAccess {
  readonly permissions: Permissions
  readonly defaultTarget?: Target
}

/**
 * The Agent-scoped target policy index.
 *
 * Roots are registered explicitly. A managed child must be registered before
 * its activation can issue a tool call; an absent row is never an unrestricted
 * root. Durable adapters complete `setDefaultTarget` only after their write is
 * durable, so a later context cannot observe a default that was not persisted.
 */
export interface AgentAccessStore {
  registerRoot(agentId: string): void
  registerManaged(agentId: string, access: AgentAccess): Promise<void>
  get(agentId: string): AgentAccess | undefined
  setDefaultTarget(agentId: string, target: Target | undefined): Promise<void>
  remove(agentId: string): Promise<void>
}

/** Require one known Agent policy; an unknown managed Session fails closed. */
export function requireAgentAccess(access: AgentAccess | undefined, agentId: string): AgentAccess {
  if (access !== undefined) return access
  throw new CoreError('target_denied', `agent ${agentId} has no target policy record`, {
    reason: 'agent_record_missing',
  })
}

/** In-memory access index for core tests and non-durable embeddings. */
export class MemoryAgentAccessStore implements AgentAccessStore {
  readonly #records = new Map<string, AgentAccess>()

  registerRoot(agentId: string): void {
    this.#records.set(agentId, { permissions: { deny: [] } })
  }

  async registerManaged(agentId: string, access: AgentAccess): Promise<void> {
    this.#records.set(agentId, access)
  }

  get(agentId: string): AgentAccess | undefined {
    return this.#records.get(agentId)
  }

  async setDefaultTarget(agentId: string, target: Target | undefined): Promise<void> {
    const current = requireAgentAccess(this.#records.get(agentId), agentId)
    this.#records.set(agentId, {
      permissions: current.permissions,
      ...(target === undefined ? {} : { defaultTarget: target }),
    })
  }

  async remove(agentId: string): Promise<void> {
    this.#records.delete(agentId)
  }
}
