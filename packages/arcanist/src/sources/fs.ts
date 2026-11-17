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
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { imageTransform } from '#arcanist/selection/core'
import { readItems } from '#arcanist/selection/items'
import { assertSelector } from '#arcanist/selection/schema'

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
 * One page of a file, as the node rendered it.
 *
 * The node folded the lines, numbered them and cut the page; this side only
 * forwards the selector and reads the facts back.
 */
interface ReadPage {
  readonly path: string
  readonly text: string
  readonly first_line: number
  readonly last_line: number
  readonly total_lines: number
  readonly next_selector?: readonly string[]
  readonly truncated: boolean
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
  readonly truncated: boolean
  readonly next_selector?: readonly string[]
}

interface WriteResult {
  readonly path: string
  readonly version: string
}

function scopeParams(scope: Scope, path: string): { workspace?: string; path: string } {
  return { path, ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }) }
}

/** The public `target` spelling for one resolved scope. */
function targetOf(scope: Scope): string {
  return scope.workspace === undefined ? `node:${scope.node}` : `ws:${scope.workspace}`
}

/**
 * The rendered page plus what the text cannot say: whether the budget cut it and
 * what to read next.
 *
 * The continuation names the target and path the caller used, so the hint is
 * copy-pasteable, and the selector the node offered, so `raw` and the unread
 * ranges survive.
 */
function renderPage(page: ReadPage, path: string, target: string): string {
  const notes: string[] = []
  if (page.truncated) {
    notes.push('the page stopped at its byte budget')
  }
  if (page.next_selector !== undefined) {
    const selector = JSON.stringify(page.next_selector)
    notes.push(
      `next: read { target: ${JSON.stringify(target)}, path: ${JSON.stringify(path)}, selector: ${selector} }`,
    )
  }
  return notes.length === 0 ? page.text : `${page.text}\n${notes.join('\n')}`
}

function renderEntries(result: ListResult, path: string, target: string): string {
  const text = result.entries
    .map(
      (entry) =>
        `${entry.name} (${entry.kind}${entry.size === undefined ? '' : `, ${entry.size} B`})`,
    )
    .join('\n')
  if (result.next_selector === undefined) return text
  return `${text}\nnext: read { target: ${JSON.stringify(target)}, path: ${JSON.stringify(path)}, selector: ${JSON.stringify(result.next_selector)} }`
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
  return version === undefined ? { kind: 'observed' } : { kind: 'version', version }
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
          observations.record(scope, path, stored.version)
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
        return textProduced(list as unknown as Json, renderEntries(list, path, targetOf(scope)))
      }

      const page = await rpc.request<ReadPage>(scope.node, METHOD_FS_READ, {
        ...scopeParams(scope, path),
        ...(window.selector === undefined ? {} : { selector: window.selector }),
        ...(window.maxBytes === undefined ? {} : { max_bytes: window.maxBytes }),
      })
      observations.record(scope, path, page.version)
      return textProduced(page as unknown as Json, renderPage(page, path, targetOf(scope)))
    },

    async write(scope, path, content) {
      const result = await rpc.request<WriteResult>(scope.node, METHOD_FS_WRITE, {
        ...scopeParams(scope, path),
        content,
        precondition: preconditionFor(observations, scope, path),
      })
      // The answer's version is what the next mutation must name, so the map
      // follows every successful write without a second read.
      observations.record(scope, path, result.version)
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
      observations.record(scope, path, result.version)
      return textProduced(
        result as unknown as Json,
        `edited ${result.path} (${result.replacements} replacements)`,
      )
    },

    async delete(scope, path, recursive) {
      const result = await rpc.request<{ path: string; count: number }>(
        scope.node,
        METHOD_FS_DELETE,
        {
          ...scopeParams(scope, path),
          recursive,
        },
      )
      return textProduced(result, `deleted ${result.count} entries under ${result.path}`)
    },

    async glob(scope, path, pattern, selector) {
      const result = await rpc.request<{
        matches: readonly { path: string }[]
        total: number
        truncated: boolean
        next_selector?: readonly string[]
      }>(scope.node, METHOD_SEARCH_GLOB, {
        ...scopeParams(scope, path),
        pattern,
        max_results: 1000,
        ...(selector === undefined ? {} : { selector }),
      })
      const text = result.matches.map((match) => match.path).join('\n') || '(no matches)'
      const notes =
        result.next_selector === undefined
          ? text
          : `${text}\nnext: glob { target: ${JSON.stringify(targetOf(scope))}, path: ${JSON.stringify(path)}, pattern: ${JSON.stringify(pattern)}, selector: ${JSON.stringify(result.next_selector)} }`
      return textProduced(result as unknown as Json, notes)
    },

    async grep(scope, path, pattern, options) {
      const result = await rpc.request<{
        matches: readonly { path: string; line: number; text: string }[]
        total: number
        truncated: boolean
        next_selector?: readonly string[]
      }>(scope.node, METHOD_SEARCH_GREP, {
        ...scopeParams(scope, path),
        pattern,
        max_results: 1000,
        ...(options.mode === 'count' || options.selector === undefined
          ? {}
          : { selector: options.selector }),
      })
      if (options.mode === 'count') {
        const counts = new Map<string, number>()
        for (const match of result.matches) {
          counts.set(match.path, (counts.get(match.path) ?? 0) + 1)
        }
        const rows = [...counts.entries()]
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([file, count]) => ({ path: file, count }))
        const page = readItems(rows, options.selector, READ_CAPABILITIES['grep.count'])
        const text =
          page.items.map((row) => `${row.path}: ${row.count}`).join('\n') || '(no matches)'
        const notes =
          page.nextSelector === undefined
            ? text
            : `${text}\nnext: grep { target: ${JSON.stringify(targetOf(scope))}, path: ${JSON.stringify(path)}, pattern: ${JSON.stringify(pattern)}, mode: "count", selector: ${JSON.stringify(page.nextSelector)} }`
        return textProduced(
          {
            counts: page.items.map((row) => ({ path: row.path, count: row.count })),
            total: page.total,
            truncated: result.truncated || page.truncated,
            ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
          },
          notes,
        )
      }
      const text = result.matches
        .map((match) => `${match.path}:${match.line}: ${match.text}`)
        .join('\n')
      const notes =
        result.next_selector === undefined
          ? text || '(no matches)'
          : `${text || '(no matches)'}\nnext: grep { target: ${JSON.stringify(targetOf(scope))}, path: ${JSON.stringify(path)}, pattern: ${JSON.stringify(pattern)}, selector: ${JSON.stringify(result.next_selector)} }`
      return textProduced(result as unknown as Json, notes)
    },
  }
}
