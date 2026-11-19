import { CoreError } from '#arcanist/domain/errors'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readGlobalEntries } from '#arcanist/selection/core'
import { readLines } from '#arcanist/selection/lines'

import type { FsListEntry } from 'sigil'

import type { GlobalStorePort } from '#arcanist/ports/types'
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
    async list(prefix, selector) {
      const all = await store.list()
      const root = prefix === undefined || prefix === '' || prefix === '.'
      const wanted = root ? '' : prefix.endsWith('/') ? prefix : `${prefix}/`
      const entries = root ? all : all.filter((row) => row.file.startsWith(wanted))
      const { page, indices } = readGlobalEntries(
        entries.map((row): FsListEntry => ({ name: row.file, kind: 'file', size: row.bytes })),
        selector,
      )
      // The document's own row is the virtual path the caller copies, even when
      // the listing was narrowed to a subdirectory; only `path` stays the
      // directory the caller asked for, so the continuation replays it verbatim.
      const path = root ? '.' : prefix
      const files = indices.map((index) => {
        const row = entries[index]
        return { file: row.file, bytes: row.bytes, updatedAt: row.updatedAt }
      })
      return textProduced(
        { path, files, total: entries.length, ...pageFields(page) },
        pageText(page, continuation(page, 'read', { target: 'global', path })),
      )
    },
    async read(file, selector) {
      const row = await store.read(file)
      const page = readLines(row.body, selector, READ_CAPABILITIES['global.read'])
      const notes =
        page.nextSelector === undefined
          ? page.text
          : `${page.text}\nnext: read { target: "global", path: ${JSON.stringify(file)}, selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          file,
          updatedAt: row.updatedAt,
          first_line: page.firstLine,
          last_line: page.lastLine,
          total_lines: page.totalLines,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        notes,
      )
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
