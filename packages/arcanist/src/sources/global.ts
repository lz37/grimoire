import { CoreError } from '#arcanist/domain/errors'
import {
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_REMOVE_MAX_KEYS,
  GLOBAL_ROOT,
  globalBodyRefusal,
  globalFilePath,
  globalRemovalFile,
  globalRemovalTarget,
} from '#arcanist/domain/global'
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
import type { GlobalRemovalTarget } from '#arcanist/domain/global'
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

/** Refuse a file address the global layer does not store. */
function requireGlobalFile(file: string): void {
  if (globalFilePath(file) !== undefined) return
  throw new CoreError('path_invalid', `global file ${file} is not stored`, {
    reason: 'not_found',
  })
}

/** Refuse a write address the global layer does not store. */
function requireGlobalWritePath(file: string): void {
  if (globalFilePath(file) !== undefined) return
  throw new CoreError(
    'path_invalid',
    `${JSON.stringify(file)} is not a writable path in ${GLOBAL_ROOT}`,
  )
}

/** Refuse a body above the layer's write cap before it reaches storage. */
function requireGlobalBodyFits(file: string, body: string): void {
  const oversize = globalBodyRefusal(file, body)
  if (oversize === undefined) return
  const path = `${GLOBAL_ROOT}/${file}`
  throw new CoreError(
    'path_invalid',
    `${path} would hold ${oversize.bytes} bytes; a global file is at most ${GLOBAL_BODY_MAX_BYTES} bytes`,
    { reason: 'body_too_large', path, bytes: oversize.bytes },
  )
}

/** Refuse a removal address that names no removal unit. */
function requireGlobalRemovalTarget(file: string): GlobalRemovalTarget {
  const target = globalRemovalTarget(file)
  if (target === undefined) {
    throw new CoreError('path_invalid', `global file ${file} is not a removable path`, {
      reason: 'not_found',
    })
  }
  return target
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

/** The global layer over a key/value store port. */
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
      requireGlobalFile(file)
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
      requireGlobalWritePath(file)
      requireGlobalBodyFits(file, body)
      const row =
        expected === undefined
          ? await store.write(file, body)
          : await store.write(file, body, expected)
      observations.record(GLOBAL_SCOPE, file, globalVersion(row.updatedAt))
      return textProduced({ file, updatedAt: row.updatedAt }, `wrote ${file} (${body.length} B)`)
    },
    async edit(file, op) {
      const expected = programVersion(observations, GLOBAL_SCOPE, file, call)
      requireGlobalFile(file)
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
      requireGlobalBodyFits(file, next)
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
      const target = requireGlobalRemovalTarget(file)
      const removal = sdk?.removal
      if (removal !== undefined) {
        const key = globalRemovalFile(target)
        let removed: string | undefined
        await store.delete(key, (storageKey) => {
          const expected = removal.versionFor(storageKey)
          if (expected === undefined) {
            throw new CoreError('precondition_failed', `read ${storageKey} before removing it`, {
              reason: 'not_observed',
              path: storageKey,
            })
          }
          removed = storageKey
          return expected
        })
        if (removed !== undefined) observations.record(GLOBAL_SCOPE, removed, null)
        return textProduced({ file, deleted: true }, `deleted ${file}`)
      }
      // A delete may remove a unit (one file, or a whole skill directory).
      // Remember every stored key that disappears before the port drops it, so
      // a later same-Agent guarded create sees absence for the key it names
      // rather than a stale pre-delete version.
      const all = await store.list()
      const removed = all.filter((row) =>
        target.kind === 'file' ? row.file === target.path : row.file.startsWith(target.prefix),
      )
      if (target.kind === 'file') {
        await store.delete(target.path)
      } else {
        if (removed.length > GLOBAL_REMOVE_MAX_KEYS) {
          throw new CoreError(
            'path_invalid',
            `skill ${target.name} has ${removed.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
            { reason: 'too_many_entries' },
          )
        }
        for (const row of removed) {
          // oxlint-disable-next-line no-await-in-loop -- A failed removal must not start later removals.
          await store.delete(row.file)
        }
      }
      observations.record(GLOBAL_SCOPE, file, null)
      for (const row of removed) observations.record(GLOBAL_SCOPE, row.file, null)
      return textProduced({ file, deleted: true }, `deleted ${file}`)
    },
  }
}
