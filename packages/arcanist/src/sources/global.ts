import { CoreError } from '#arcanist/domain/errors'
import {
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_REMOVE_MAX_KEYS,
  GLOBAL_ROOT,
  GLOBAL_SKILLS_PREFIX,
  globalBodyRefusal,
  globalDirectoryPath,
  globalFilePath,
  globalRemovalCovers,
  globalRemovalTarget,
} from '#arcanist/domain/global'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { programFs } from '#arcanist/program/context'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readGlobalEntries } from '#arcanist/selection/core'
import { readLines } from '#arcanist/selection/lines'
import { programVersion } from '#arcanist/sources/program-version'
import { fileReadHistory, globalFileResource, readSelectorKey } from '#arcanist/tools/history'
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

/** The skill directory prefix a file path belongs to, when it is a skill file. */
function skillPrefixOf(file: string): string | undefined {
  if (!file.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const rest = file.slice(GLOBAL_SKILLS_PREFIX.length)
  const name = rest.split('/')[0]
  return name === undefined || name.length === 0 ? undefined : `${GLOBAL_SKILLS_PREFIX}${name}/`
}

/** Refuse a skill write that would grow its directory beyond the removal budget. */
function requireSkillRoom(file: string, rows: readonly { readonly file: string }[]): void {
  const prefix = skillPrefixOf(file)
  if (prefix === undefined) return
  if (rows.some((row) => row.file === file)) return
  const members = rows.filter(
    (row) => globalFilePath(row.file) !== undefined && row.file.startsWith(prefix),
  )
  if (members.length < GLOBAL_REMOVE_MAX_KEYS) return
  const name = prefix.slice(GLOBAL_SKILLS_PREFIX.length, -1)
  throw new CoreError(
    'path_invalid',
    `skill ${name} has ${members.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file skill budget`,
    { reason: 'too_many_entries' },
  )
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
  async function listDirectory(
    prefix: string | undefined,
    selector: readonly string[] | undefined,
  ) {
    const all = (await store.list()).filter((row) => globalFilePath(row.file) !== undefined)
    const root = prefix === undefined || prefix === '' || prefix === '.' || prefix === './'
    const canonical = root ? '.' : globalDirectoryPath(prefix)
    if (canonical === undefined) {
      const trimmed = prefix?.endsWith('/') ? prefix.slice(0, -1) : prefix
      if (trimmed !== undefined && globalFilePath(trimmed) !== undefined) {
        throw new CoreError('path_invalid', `${prefix ?? ''} is not a directory`, {
          reason: 'not_a_directory',
        })
      }
      throw new CoreError('path_invalid', `global directory ${prefix ?? ''} is not stored`, {
        reason: 'not_found',
      })
    }
    const entries =
      canonical === '.' ? all : all.filter((row) => row.file.startsWith(`${canonical}/`))
    if (canonical !== '.' && entries.length === 0 && all.some((row) => row.file === canonical)) {
      throw new CoreError('path_invalid', `${prefix ?? canonical} is not a directory`, {
        reason: 'not_a_directory',
      })
    }
    const path = canonical === '.' ? '.' : (prefix ?? '.')
    if (sdk?.read === 'directory') {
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
  }

  return {
    async list(prefix, selector) {
      return await listDirectory(prefix, selector)
    },
    async read(file, selector) {
      if (globalFilePath(file) === undefined) {
        if (sdk?.read !== 'file' && globalDirectoryPath(file) !== undefined) {
          return await listDirectory(file, selector)
        }
        requireGlobalFile(file)
      }
      let row: { readonly body: string; readonly updatedAt: number }
      try {
        row = await store.read(file)
      } catch (error) {
        if (sdk?.read !== 'file' && globalDirectoryPath(file) !== undefined) {
          const all = (await store.list()).filter(
            (entry) => globalFilePath(entry.file) !== undefined,
          )
          if (all.some((entry) => entry.file.startsWith(`${file}/`))) {
            return await listDirectory(file, selector)
          }
        }
        throw error
      }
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
      const history = fileReadHistory({
        resource: globalFileResource(file),
        version: globalVersion(row.updatedAt),
        selector: readSelectorKey(selector),
        complete: !page.truncated && page.nextSelector === undefined,
      })
      const produced = withProgram(result, (shown, attached) => {
        // Only a successful, complete program read establishes the observation.
        if (call?.program === undefined || attached?.status === 'complete') {
          observations.record(GLOBAL_SCOPE, file, globalVersion(row.updatedAt))
        }
        return textProduced(shown as unknown as Json, notes)
      })
      return history === undefined ? produced : { ...produced, history }
    },
    async write(file, body) {
      const expected = programVersion(observations, GLOBAL_SCOPE, file, call)
      requireGlobalWritePath(file)
      requireGlobalBodyFits(file, body)
      if (skillPrefixOf(file) !== undefined) requireSkillRoom(file, await store.list())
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
      const removal = sdk?.removal ?? call?.bridge?.files?.removal
      const all = await store.list()
      const covered = all.filter(
        (row) => globalFilePath(row.file) !== undefined && globalRemovalCovers(target, row.file),
      )
      if (
        target.kind === 'file' &&
        covered.length === 0 &&
        all.some(
          (row) => globalFilePath(row.file) !== undefined && row.file.startsWith(`${target.path}/`),
        )
      ) {
        throw new CoreError('path_invalid', `global file ${file} is not a removable path`, {
          reason: 'not_found',
        })
      }
      if (target.kind === 'skill' && covered.length > GLOBAL_REMOVE_MAX_KEYS) {
        throw new CoreError(
          'path_invalid',
          `skill ${target.name} has ${covered.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
          { reason: 'too_many_entries' },
        )
      }
      const requireObserved = (storageKey: string): string => {
        const expected = removal?.versionFor(storageKey)
        if (expected === undefined) {
          throw new CoreError('precondition_failed', `read ${storageKey} before removing it`, {
            reason: 'not_observed',
            path: storageKey,
          })
        }
        return expected
      }
      if (removal !== undefined) {
        if (target.kind === 'file') {
          const expected = requireObserved(target.path)
          await store.delete(target.path, { versions: { [target.path]: expected } })
          observations.record(GLOBAL_SCOPE, target.path, null)
          return textProduced({ file, deleted: true }, `deleted ${file}`)
        }
        const expected: Record<string, string> = {}
        expected[target.manifest] = requireObserved(target.manifest)
        if (!covered.some((row) => row.file === target.manifest)) {
          throw new CoreError(
            'precondition_failed',
            `observed version for ${target.manifest} is stale`,
            { reason: 'stale_version', path: target.manifest },
          )
        }
        for (const row of covered) {
          const version = requireObserved(row.file)
          if (version !== globalVersion(row.updatedAt)) {
            throw new CoreError(
              'precondition_failed',
              `observed version for ${row.file} is stale`,
              { reason: 'stale_version', path: row.file },
            )
          }
          expected[row.file] = version
        }
        const descendants = removal.descendants()
        if (descendants !== undefined) {
          for (const [path, version] of Object.entries(descendants)) {
            if (!globalRemovalCovers(target, path) || globalFilePath(path) === undefined) continue
            const row = covered.find((candidate) => candidate.file === path)
            if (row === undefined || globalVersion(row.updatedAt) !== version) {
              throw new CoreError('precondition_failed', `observed version for ${path} is stale`, {
                reason: 'stale_version',
                path,
              })
            }
            expected[path] = version
          }
        }
        await store.delete(file, { versions: expected })
        observations.record(GLOBAL_SCOPE, file, null)
        for (const row of covered) observations.record(GLOBAL_SCOPE, row.file, null)
        return textProduced({ file, deleted: true }, `deleted ${file}`)
      }
      // Direct removal keeps its unguarded rule, but covers the unit atomically:
      // the store validates the count and all permissions before deleting any
      // member, so a refused group removal never leaves half a skill behind.
      await store.delete(file)
      observations.record(GLOBAL_SCOPE, file, null)
      for (const row of covered) observations.record(GLOBAL_SCOPE, row.file, null)
      return textProduced({ file, deleted: true }, `deleted ${file}`)
    },
  }
}
