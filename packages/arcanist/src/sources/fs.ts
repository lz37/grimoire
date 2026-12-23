import {
  METHOD_FS_DELETE,
  METHOD_FS_EDIT,
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { imageProduced } from '#arcanist/render/image'
import { continuation, pageText, textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { imageTransform } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'

import type { FsDeleteResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type { ImagePort, ObservationStore, Precondition, RpcPort } from '#arcanist/ports/types'
import type { EditOp, FsSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

/**
 * `fs.stat`'s kind, which is the node's `EntryKind`.
 *
 * It is deliberately not the listing's three-value kind: a stat describes what a
 * *target* is (`file`, `directory`, `other`), while a listing describes a *child*
 * (`file`, `dir`, `link`). Reading a directory is decided from this one.
 */
interface StatResult {
  readonly kind: 'file' | 'directory' | 'other'
}

/**
 * One page of an already-laid-out reading document.
 *
 * The node folded the lines, numbered them and cut the page; this side only
 * forwards the selector and reads the facts back. A directory, a glob and a
 * grep answer the same envelope: the rendered Markdown is the document.
 */
interface ReadPage {
  readonly text: string
  readonly first_line: number
  readonly last_line: number
  readonly total_lines: number
  readonly next_selector?: readonly string[]
  readonly truncated: boolean
}

/** One page of a file, as the node rendered it. */
interface ReadResult extends ReadPage {
  readonly path: string
  readonly version: string
  readonly resolved_as: 'literal' | 'lines'
  readonly workspace?: string
}

interface ListEntry {
  readonly name: string
  readonly kind: 'file' | 'dir' | 'link'
  readonly size?: number
}

interface ListResult {
  readonly path: string
  readonly entries: readonly ListEntry[]
  readonly total: number
  readonly page: ReadPage
}

interface PathMatch {
  readonly path: string
  readonly kind: 'file' | 'directory' | 'other'
}

interface GlobResult {
  readonly path: string
  readonly matches: readonly PathMatch[]
  readonly total: number
  readonly page: ReadPage
  readonly workspace?: string
}

interface LineMatch {
  readonly path: string
  readonly line: number
  readonly text: string
}

interface FileCount {
  readonly path: string
  readonly count: number
}

/** The rows a grep answer carries, by mode: matching lines, or per-file counts. */
type GrepRows =
  | { readonly mode: 'content'; readonly matches: readonly LineMatch[] }
  | { readonly mode: 'count'; readonly counts: readonly FileCount[] }

interface GrepResult {
  readonly path: string
  readonly rows: GrepRows
  readonly total: number
  readonly page: ReadPage
  readonly workspace?: string
}

interface WriteResult {
  readonly path: string
  readonly version: string
}

/**
 * Record one successful observation under the requested spelling and the
 * node-resolved path it named.
 *
 * The requested spelling's version is the guard for a later mutation through
 * that same spelling: if a symlink or alias points somewhere else by then, the
 * node compares this version against the new target and refuses instead of
 * borrowing another path's observation. The resolved path lets a call that
 * copies the node's answer back keep its chain without a reread. Neither path
 * is resolved here; an empty resolved spelling is ignored rather than invented.
 */
function recordVersion(
  observations: ObservationStore,
  scope: Scope,
  requested: string,
  resolved: string | undefined,
  version: string,
): void {
  observations.record(scope, requested, version)
  if (resolved !== undefined && resolved.length > 0 && resolved !== requested) {
    observations.record(scope, resolved, version)
  }
}

/**
 * Turn a successful delete into absent guards for the entries the node says it
 * removed.
 *
 * Failed entries are still on disk and keep their observations. The requested
 * spelling is cleared only when the node reports that entry itself removed, so
 * a partial recursive delete leaves the requested directory's guard alone and
 * deleting a symlink never clears its target's observation.
 */
function recordDeleted(
  observations: ObservationStore,
  scope: Scope,
  requested: string,
  result: FsDeleteResult,
): void {
  const removed = new Set<string>()
  for (const entry of result.deleted) {
    if (entry.path.length === 0) continue
    removed.add(entry.path)
    observations.record(scope, entry.path, null)
  }
  if (removed.has(result.path)) observations.record(scope, requested, null)
}

function scopeParams(scope: Scope, path: string): { workspace?: string; path: string } {
  return { path, ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }) }
}

/** The public `target` spelling for one resolved scope. */
function targetOf(scope: Scope): string {
  return scope.workspace === undefined ? `node:${scope.node}` : `ws:${scope.workspace}`
}

/**
 * The guard one mutation sends: the version this process last read, or `observed`.
 *
 * The plugin never stats a target and never decides whether a read is still
 * valid; the node owns read-before-write, including its own window. So an
 * unknown target is not a refusal here — it is `observed`, which tells the node
 * to apply that rule itself and to answer `precondition_failed` (or its own
 * `fs_*` code) when it does not hold.
 */
function preconditionFor(observations: ObservationStore, scope: Scope, path: string): Precondition {
  const version = observations.get(scope, path)
  if (version === undefined) return { kind: 'observed' }
  return version === null ? { kind: 'absent' } : { kind: 'version', version }
}

/**
 * Files on a node, over the field-based RPC.
 *
 * `mode: "img"` is the one read that is not a text window: it goes to the
 * deployment's image port, which streams the bytes from the node and saves them,
 * and comes back as an attachment the model can look at. A host that composed no
 * image port cannot complete it, and says so instead of printing base64 into a
 * text window.
 *
 * @param rpc - the node request face.
 * @param image - the image port, when this deployment can store images.
 * @param observations - the versions this process has read; a mutation names one,
 *   or sends `observed` when it has none, and the node decides.
 */
export function fsSource(
  rpc: RpcPort,
  image?: ImagePort,
  observations: ObservationStore = new MemoryObservationStore(),
  call?: CallContext,
): FsSource {
  return {
    async read(scope, path, window: Window): Promise<Produced> {
      if (window.mode === 'img') {
        if (image === undefined) {
          throw new CoreError(
            'upstream_error',
            'this deployment cannot read images: no image port is mounted',
          )
        }
        // An image read carries one image token: `img` streams the file as it
        // is, `img:rect=...`/`img:scale=...` names the one transform the node
        // applies before streaming. A selector that would mix it with a text
        // window is refused here, so nothing on this side decides pixels.
        const transform = imageTransform(window.selector)
        const callOptions = call === undefined ? {} : { signal: call.signal, agent: call.agentId }
        const stored =
          call === undefined && transform === undefined
            ? await image.read(scope, path)
            : await image.read(scope, path, {
                ...callOptions,
                ...(transform === undefined ? {} : { transform }),
              })
        if (stored.version !== undefined) {
          recordVersion(observations, scope, path, stored.path, stored.version)
        }
        return imageProduced(stored)
      }

      const stat = await rpc.request<StatResult>(
        scope.node,
        METHOD_FS_STAT,
        scopeParams(scope, path),
      )
      if (stat.kind === 'directory') {
        assertSelector(READ_CAPABILITIES['read.directory'], window.selector)
        const list = await rpc.request<ListResult>(scope.node, METHOD_FS_LIST, {
          ...scopeParams(scope, path),
          ...(window.selector === undefined ? {} : { selector: window.selector }),
        })
        const next = continuation(list.page, 'read', {
          target: targetOf(scope),
          path: list.path,
        })
        return textProduced(list as unknown as Json, pageText(list.page, next))
      }

      const page = await rpc.request<ReadResult>(scope.node, METHOD_FS_READ, {
        ...scopeParams(scope, path),
        ...(window.selector === undefined ? {} : { selector: window.selector }),
      })
      recordVersion(observations, scope, path, page.path, page.version)
      const next = continuation(page, 'read', {
        target: targetOf(scope),
        path: page.path,
      })
      return textProduced(page as unknown as Json, pageText(page, next))
    },

    async write(scope, path, content) {
      const result = await rpc.request<WriteResult>(scope.node, METHOD_FS_WRITE, {
        ...scopeParams(scope, path),
        content,
        precondition: preconditionFor(observations, scope, path),
      })
      // The answer's version is what the next mutation must name, so the map
      // follows every successful write without a second read.
      recordVersion(observations, scope, path, result.path, result.version)
      return textProduced(result as unknown as Json, `wrote ${result.path}`)
    },

    async edit(scope, path, op: EditOp) {
      const result = await rpc.request<WriteResult & { readonly replacements: number }>(
        scope.node,
        METHOD_FS_EDIT,
        {
          ...scopeParams(scope, path),
          old_string: op.oldString,
          new_string: op.newString,
          replace_all: op.replaceAll,
          precondition: preconditionFor(observations, scope, path),
        },
      )
      recordVersion(observations, scope, path, result.path, result.version)
      return textProduced(
        result as unknown as Json,
        `edited ${result.path} (${result.replacements} replacements)`,
      )
    },

    async delete(scope, path, recursive) {
      const result = await rpc.request<FsDeleteResult>(scope.node, METHOD_FS_DELETE, {
        ...scopeParams(scope, path),
        recursive,
      })
      recordDeleted(observations, scope, path, result)
      return textProduced(result, `deleted ${result.count} entries under ${result.path}`)
    },

    async glob(scope, path, pattern, selector) {
      const result = await rpc.request<GlobResult>(scope.node, METHOD_SEARCH_GLOB, {
        ...scopeParams(scope, path),
        pattern,
        ...(selector === undefined ? {} : { selector }),
      })
      const next = continuation(result.page, 'glob', {
        target: targetOf(scope),
        path: result.path,
        pattern,
      })
      return textProduced(result as unknown as Json, pageText(result.page, next))
    },

    async grep(scope, path, pattern, options) {
      const mode = options.mode ?? 'content'
      const result = await rpc.request<GrepResult>(scope.node, METHOD_SEARCH_GREP, {
        ...scopeParams(scope, path),
        pattern,
        ...(mode === 'count' ? { mode } : {}),
        ...(options.selector === undefined ? {} : { selector: options.selector }),
      })
      // The node counted the complete match set, so the document is the answer:
      // this side never re-aggregates a returned subset.
      const next = continuation(result.page, 'grep', {
        target: targetOf(scope),
        path: result.path,
        pattern,
        ...(mode === 'count' ? { mode } : {}),
      })
      return textProduced(result as unknown as Json, pageText(result.page, next))
    },
  }
}
