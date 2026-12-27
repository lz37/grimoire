import type { AgentAccessStore } from '#arcanist/domain/access'
import type { ActivationLedger } from '#arcanist/runtime/activation'

/** Only an ordinary Session creates ephemeral access; managed Sessions must already have a row. */
export function registerAgentInstance(
  id: string,
  origin: 'root' | 'managed',
  access: Pick<AgentAccessStore, 'registerRoot'>,
): void {
  if (origin === 'root') access.registerRoot(id)
}

interface InstanceResources {
  readonly access: { releaseRoot(id: string): void }
  readonly ledger: Pick<ActivationLedger, 'removeParent'>
  readonly dispose: (id: string) => void
  readonly releaseLeases: (id: string) => void
}

/** Retire runtime state without touching the durable access of a resumable Session. */
export function releaseAgentInstance(
  { id, instance, current }: { id: string; instance: object; current: object | undefined },
  resources: InstanceResources,
): void {
  if (current !== undefined && current !== instance) return
  resources.access.releaseRoot(id)
  resources.ledger.removeParent(id)
  try {
    resources.dispose(id)
  } finally {
    resources.releaseLeases(id)
  }
}
