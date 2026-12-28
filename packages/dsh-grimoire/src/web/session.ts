import { createResourceCatalog, createScopedResourceOperations } from 'arcanist'

import { workspaceListing } from '#dsh-grimoire/web/workspaces'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Arcanist, ResourceCatalog, RuntimePorts, ScopedResourceOperations } from 'arcanist'
import type { SigilHub } from 'sigil'

import type { WebWorkspace } from '#dsh-grimoire/web/contract'

export interface WorkspaceChange {
  readonly kind: 'opened' | 'closed' | 'default'
  readonly target: WebWorkspace['target']
  readonly node: string
  readonly nodeId: string
  readonly generation: number
  readonly registration: string
  readonly details?: string
}

interface OwnerRequest {
  readonly agent: Agent
  readonly core: Arcanist
  readonly ports: RuntimePorts
  readonly hub: SigilHub
  /** Unique for a live Root and a single preset installation. Never the session id. */
  readonly state: object
  readonly signal: AbortSignal
  current(this: void): void
  changed(): void
  notify(change: WorkspaceChange): void
}

export interface WebSession extends OwnerRequest {
  readonly agentId: string
  readonly operations: ScopedResourceOperations
  readonly catalog: ResourceCatalog
  targets(): Promise<readonly string[]>
}

export type WorkspaceReadScope = Pick<WebSession, 'agentId' | 'core' | 'hub' | 'signal' | 'current'>

/** Only a live, authenticated instance owner can construct this management view. */
export function ownerSession(request: OwnerRequest): WebSession {
  const agentId = String(request.agent.id)
  const targets = async (): Promise<readonly string[]> => {
    const { workspaces } = await workspaceListing(session)
    return [
      'global',
      ...request.hub.registry.list().map((node) => `node:${node.name}`),
      ...workspaces.map(({ target }) => target),
    ]
  }
  const operations = createScopedResourceOperations({
    core: request.core,
    ports: request.ports,
    agentId,
    targets,
    checkOrigin: request.current,
    userPermissions: () => {
      request.current()
      return { deny: [] }
    },
  })
  const session: WebSession = {
    ...request,
    agentId,
    targets,
    operations,
    catalog: createResourceCatalog(operations),
  }
  return session
}
