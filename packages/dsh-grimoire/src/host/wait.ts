import { METHOD_JOB_WAIT } from 'sigil'

import type { WaitSource } from 'arcanist'
import type { SigilHub } from 'sigil'

/**
 * The process-wide message door that interrupts a wait.
 *
 * Any message this host injects — a finished job, a settled subagent, a node
 * replacement — is announced here before the next step. A wait that is parked
 * answers with `message` instead of blocking until its budget expires, exactly
 * as if the message had reached the Agent.
 */
export class HostBroker {
  readonly #listeners = new Map<string, Set<() => void>>()

  /** Announce one delivered (or about to be delivered) message to one Agent. */
  announce(agentId: string): void {
    const listeners = this.#listeners.get(agentId)
    if (listeners === undefined) return
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // A wake-up is not a decision; one failing listener must not starve the rest.
      }
    }
  }

  onAnnounce(agentId: string, listener: () => void): () => void {
    const listeners = this.#listeners.get(agentId) ?? new Set<() => void>()
    listeners.add(listener)
    this.#listeners.set(agentId, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.#listeners.delete(agentId)
    }
  }
}

interface WaitPortOptions {
  readonly hub: Pick<SigilHub, 'request'>
  readonly ledger: WaitSource['ledger']
  readonly broker: Pick<HostBroker, 'onAnnounce'>
}

export function createWaitPort({ hub, ledger, broker }: WaitPortOptions): WaitSource {
  return {
    requestNode: (node, params, options) => hub.request(node, METHOD_JOB_WAIT, params, options),
    ledger,
    onMessage: (agentId, listener) => broker.onAnnounce(agentId, listener),
  }
}
