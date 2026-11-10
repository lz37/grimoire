import { CoreError } from '#arcanist/domain/errors'
import type { GlobalStorePort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { GlobalSource } from '#arcanist/sources/types'

function occurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/** The dsh-side global layer over a key/value store port. */
export function globalSource(store: GlobalStorePort): GlobalSource {
  return {
    async list() {
      const rows = await store.list()
      const files = rows.map((row) => ({
        file: row.file,
        bytes: row.bytes,
        updatedAt: row.updatedAt,
      }))
      return textProduced(
        { files },
        rows.map((row) => `${row.file} (${row.bytes} B)`).join('\n') || '(no global files)',
      )
    },
    async read(file) {
      const row = await store.read(file)
      return textProduced({ file, updatedAt: row.updatedAt }, row.body)
    },
    async write(file, body) {
      const row = await store.write(file, body)
      return textProduced({ file, updatedAt: row.updatedAt }, `wrote ${file} (${body.length} B)`)
    },
    async edit(file, op) {
      const row = await store.read(file)
      const count = occurrences(row.body, op.oldString)
      if (count === 0) {
        throw new CoreError('edit_no_match', `no match for old_string in ${file}`)
      }
      if (count > 1 && !op.replaceAll) {
        throw new CoreError('edit_ambiguous', `${count} matches for old_string in ${file}`, {
          matches: count,
        })
      }
      const next = op.replaceAll
        ? row.body.split(op.oldString).join(op.newString)
        : row.body.replace(op.oldString, op.newString)
      const written = await store.write(file, next)
      return textProduced(
        { file, updatedAt: written.updatedAt, replacements: op.replaceAll ? count : 1 },
        `updated ${file}`,
      )
    },
    async delete(file) {
      await store.delete(file)
      return textProduced({ file, deleted: true }, `deleted ${file}`)
    },
  }
}
