import { CoreError } from '#arcanist/domain/errors'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { programFs } from '#arcanist/program/context'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readGlobalEntries } from '#arcanist/selection/core'
import { readLines } from '#arcanist/selection/lines'
import { programVersion } from '#arcanist/sources/program-version'
import { programOf, withProgram } from '#arcanist/tools/produced'

import type { FsListEntry } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { GlobalStorePort, ObservationStore } from '#arcanist/ports/types'
import type { GlobalSource } from '#arcanist/sources/types'
import type { CallContext } from '#arcanist/tools/spec'

/** The virtual layer has no node or workspace; a sentinel keeps its keys distinct. */
const GLOBAL_SCOPE: Scope = { node: '\0global' }

/** The store's observation token for one row. */
function globalVersion(updatedAt: number): string {
  return String(updatedAt)
}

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
export function globalSource(
  store: GlobalStorePort,
  call?: CallContext,
  observations: ObservationStore = new MemoryObservationStore(),
): GlobalSource {
  const sdk = programFs(call)
  return {
    async list(prefix, selector) {
      const all = await store.list()
      const root =
        prefix === undefined ||
        prefix === '' ||
        prefix === '.' ||
        (sdk?.read === 'directory' && prefix === './')
      const wanted = root ? '' : prefix.endsWith('/') ? prefix : `${prefix}/`
      const entries = root ? all : all.filter((row) => row.file.startsWith(wanted))
      const path = root ? '.' : prefix
      if (sdk?.read === 'directory') {
        const file = path.endsWith('/') ? path.slice(0, -1) : path
        if (all.some((row) => row.file === file)) {
          throw new CoreError('path_invalid', `${path} is not a directory`, {
            reason: 'not_a_directory',
          })
        }
        const value = { path, files: entries, total: entries.length } as unknown as Json
        return { value, program: programOf(value, call?.program?.maxBytes) }
      }
      const { page, indices } = readGlobalEntries(
        entries.map((row): FsListEntry => ({ name: row.file, kind: 'file', size: row.bytes })),
        selector,
      )
      // The document's own row is the virtual path the caller copies, even when
      // the listing was narrowed to a subdirectory; only `path` stays the
      // directory the caller asked for, so the continuation replays it verbatim.
      const files = indices.map((index) => {
        const row = entries[index]
        return { file: row.file, bytes: row.bytes, updatedAt: row.updatedAt }
      })
      const display = { path, files, total: entries.length, ...pageFields(page) }
      const result =
        call?.program === undefined
          ? display
          : {
              ...display,
              program: programOf(
                { path, files: entries, total: entries.length } as unknown as Json,
                call.program.maxBytes,
              ),
            }
      return withProgram(result, (shown) =>
        textProduced(
          shown as unknown as Json,
          pageText(page, continuation(page, 'read', { target: 'global', path })),
        ),
      )
    },
    async read(file, selector) {
      const row = await store.read(file)
      const program = programOf(row.body, call?.program?.maxBytes)
      if (sdk?.read === 'file') {
        if (program?.status === 'complete') {
          observations.record(GLOBAL_SCOPE, file, globalVersion(row.updatedAt))
        }
        return { value: { file, updatedAt: row.updatedAt }, program }
      }
      const page = readLines(row.body, selector, READ_CAPABILITIES['global.read'])
      const notes =
        page.nextSelector === undefined
          ? page.text
          : `${page.text}\nnext: read { target: "global", path: ${JSON.stringify(file)}, selector: ${JSON.stringify(page.nextSelector)} }`
      const display = {
        file,
        updatedAt: row.updatedAt,
        first_line: page.firstLine,
        last_line: page.lastLine,
        total_lines: page.totalLines,
        truncated: page.truncated,
        ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
      }
      const result = program === undefined ? display : { ...display, program }
      return withProgram(result, (shown, attached) => {
        // Only a successful, complete program read establishes the observation.
        if (call?.program === undefined || attached?.status === 'complete') {
          observations.record(GLOBAL_SCOPE, file, globalVersion(row.updatedAt))
        }
        return textProduced(shown as unknown as Json, notes)
      })
    },
    async write(file, body) {
      const expected = programVersion(observations, GLOBAL_SCOPE, file, call)
      const row =
        expected === undefined
          ? await store.write(file, body)
          : await store.write(file, body, expected)
      observations.record(GLOBAL_SCOPE, file, globalVersion(row.updatedAt))
      return textProduced({ file, updatedAt: row.updatedAt }, `wrote ${file} (${body.length} B)`)
    },
    async edit(file, op) {
      const expected = programVersion(observations, GLOBAL_SCOPE, file, call)
      const row = await store.read(file)
      if (expected !== undefined) {
        const current = globalVersion(row.updatedAt)
        if (expected === null || expected !== current) {
          throw new CoreError('precondition_failed', `observed version for ${file} is stale`, {
            reason: 'stale_version',
          })
        }
      }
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
      const written =
        expected === undefined
          ? await store.write(file, next)
          : await store.write(file, next, expected)
      observations.record(GLOBAL_SCOPE, file, globalVersion(written.updatedAt))
      return textProduced(
        { file, updatedAt: written.updatedAt, replacements: op.replaceAll ? count : 1 },
        `updated ${file}`,
      )
    },
    async delete(file) {
      const removal = sdk?.removal
      if (removal !== undefined) {
        let removed: string | undefined
        await store.delete(file, (key) => {
          const expected = removal.versionFor(key)
          if (expected === undefined) {
            throw new CoreError('precondition_failed', `read ${key} before removing it`, {
              reason: 'not_observed',
              path: key,
            })
          }
          removed = key
          return expected
        })
        if (removed !== undefined) observations.record(GLOBAL_SCOPE, removed, null)
        return textProduced({ file, deleted: true }, `deleted ${file}`)
      }
      // A delete may remove a unit (one file, or a skill directory's real
      // SKILL.md key). Remember every stored key that disappears before the
      // port drops it, so a later same-Agent guarded create sees absence for
      // the key it names rather than a stale pre-delete version.
      const prefix = file.endsWith('/') ? file : `${file}/`
      const removed = (await store.list()).filter(
        (row) => row.file === file || row.file.startsWith(prefix),
      )
      await store.delete(file)
      observations.record(GLOBAL_SCOPE, file, null)
      for (const row of removed) observations.record(GLOBAL_SCOPE, row.file, null)
      return textProduced({ file, deleted: true }, `deleted ${file}`)
    },
  }
}
