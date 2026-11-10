import type { Json } from '#arcanist/domain/errors'
import type { ResultStorePort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { ResultSource } from '#arcanist/sources/types'

/** Per-agent result snapshots over the result store. */
export function resultSource(store: ResultStorePort): ResultSource {
  return {
    async list(agentId) {
      const rows = await store.list(agentId)
      return textProduced(
        { snapshots: rows.map((row) => ({ id: row.id, kind: row.kind, bytes: row.bytes })) },
        rows.map((row) => `${row.id} (${row.kind}, ${row.bytes} B)`).join('\n') || '(no snapshots)',
      )
    },
    async read(agentId, id, window) {
      const value = (await store.read(agentId, id, window.offset, window.limit)) as Json
      return textProduced(value, JSON.stringify(value, null, 2))
    },
  }
}
