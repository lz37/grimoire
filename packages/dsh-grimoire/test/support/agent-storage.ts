import { AGENT_ACCESS_DOMAIN, AGENT_ACCESS_TABLE } from '#dsh-grimoire/storage/agents'
import { RELEASE_DOMAIN, RELEASE_TABLE } from '#dsh-grimoire/storage/releases'

import type { AgentAccessRecord, AgentTableLike } from '#dsh-grimoire/storage/agents'
import type { ReleaseRecord, ReleaseTableLike } from '#dsh-grimoire/storage/releases'

export function managedStorage(
  records: Map<string, AgentAccessRecord>,
  options: { readonly beforePut?: (id: string) => Promise<void> } = {},
) {
  const attached = Promise.withResolvers<void>()
  const changes: string[] = []
  const table: AgentTableLike = {
    get: (id) => records.get(id),
    entries() {
      attached.resolve()
      return records.entries()
    },
    async put(id, row) {
      await options.beforePut?.(id)
      records.set(id, row)
      changes.push(`put:${id}`)
    },
    async delete(id) {
      changes.push(`delete:${id}`)
      return records.delete(id)
    },
    async update(id, transform) {
      const next = transform(records.get(id))
      records.set(id, next)
      return next
    },
  }
  const releases = new Map<string, ReleaseRecord>()
  const journal: ReleaseTableLike = {
    get: (key) => releases.get(key),
    entries: () => releases.entries(),
    async put(key, row) {
      releases.set(key, row)
    },
    async delete(key) {
      return releases.delete(key)
    },
    async update(key, transform) {
      const row = transform(releases.get(key))
      releases.set(key, row)
      return row
    },
  }
  const storageDomain = {
    async open(spec: { name: string }) {
      if (spec.name === RELEASE_DOMAIN) {
        return {
          name: spec.name,
          table: (name: string) => (name === RELEASE_TABLE ? journal : undefined),
        }
      }
      if (spec.name !== AGENT_ACCESS_DOMAIN) throw new Error(`no test storage for ${spec.name}`)
      return {
        name: spec.name,
        table: (name: string) => (name === AGENT_ACCESS_TABLE ? table : undefined),
        async close() {
          changes.push('close')
        },
      }
    },
  }
  return { storageDomain, attached: attached.promise, changes }
}
