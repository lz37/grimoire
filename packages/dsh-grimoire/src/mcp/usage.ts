import { SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { CoreError } from 'arcanist'

import type { Client } from '@modelcontextprotocol/client'
import type { ReloadImpact, ReloadPreviewResult } from 'sigil'

interface Usage {
  readonly active: Map<string, number>
  readonly sessions: Set<string>
}

/** A session dependency belongs to one live connection, never just its configured name. */
export class McpUsage {
  readonly #clients = new Map<string, Usage>()
  readonly #versions = new Map<string, number>()
  #epoch = 0

  changed(name: string) {
    this.#versions.set(name, ++this.#epoch)
  }

  disconnect(name: string) {
    this.#clients.delete(name)
    this.changed(name)
  }

  release(agent: string) {
    for (const use of this.#clients.values()) use.sessions.delete(agent)
  }

  async run<T>(
    name: string,
    client: Client,
    agent: string,
    retain: boolean,
    invoke: () => Promise<T>,
  ): Promise<T> {
    let use = this.#clients.get(name)
    if (!use) {
      use = { active: new Map(), sessions: new Set() }
      this.#clients.set(name, use)
    }
    const { active, sessions } = use
    active.set(agent, (active.get(agent) ?? 0) + 1)
    const transport = client.transport
    if (
      retain &&
      (transport instanceof SSEClientTransport ||
        (transport instanceof StreamableHTTPClientTransport && transport.sessionId !== undefined))
    ) {
      sessions.add(agent)
    }
    try {
      return await invoke()
    } finally {
      const left = (active.get(agent) ?? 1) - 1
      if (left) active.set(agent, left)
      else active.delete(agent)
    }
  }

  snapshot(names: readonly string[], owner: string, committing: boolean): ReloadPreviewResult {
    const impacted = new Map<string, ReloadImpact[]>()
    for (const server of names) {
      const use = this.#clients.get(server)
      if (!use) continue
      if (committing && use.active.size) {
        throw new CoreError(
          'precondition_failed',
          `MCP server ${server} is still serving requests`,
          { reason: 'reload_busy', server },
        )
      }
      for (const id of new Set([...use.active.keys(), ...use.sessions])) {
        if (id === owner) continue
        const impacts = impacted.get(id) ?? []
        impacts.push({ component: 'mcp', server })
        impacted.set(id, impacts)
      }
    }
    const configuration = JSON.stringify(names.map((name) => [name, this.#versions.get(name)]))
    const affected = Array.from(impacted, ([agent, impacts]) => ({ agent, impacts }))
    return {
      configuration,
      revision: JSON.stringify([owner, configuration, affected]),
      affected,
      notify_agents: [],
    }
  }
}
