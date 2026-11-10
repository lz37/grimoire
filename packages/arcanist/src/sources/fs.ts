import { CoreError, type Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import {
  MemoryObservationStore,
  type ImagePort,
  type ObservationStore,
  type Precondition,
  type RpcPort,
} from '#arcanist/ports/types'
import { imageProduced } from '#arcanist/render/image'
import { textProduced } from '#arcanist/render/text'
import type { EditOp, FsSource, GrepOpts } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'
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
}

interface WriteResult {
  readonly path: string
  readonly version: string
}

function scopeParams(scope: Scope, path: string): { workspace?: string; path: string } {
  return { path, ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }) }
}

/**
 * The rendered page plus what the text cannot say: whether the budget cut it and
 * what to read next.
 *
 * The continuation names the path the caller used, so the hint is copy-pasteable,
 * and the selector the node offered, so `raw` and the unread ranges survive.
 */
function renderPage(page: ReadPage, path: string): string {
  const notes: string[] = []
  if (page.truncated) {
    notes.push('the page stopped at its byte budget')
  }
  if (page.next_selector !== undefined) {
    const selector = JSON.stringify(page.next_selector)
    notes.push(`next: read { path: ${JSON.stringify(path)}, selector: ${selector} }`)
  }
  return notes.length === 0 ? page.text : `${page.text}\n${notes.join('\n')}`
}

function renderEntries(result: ListResult): string {
  return result.entries
    .map(
      (entry) =>
        `${entry.name} (${entry.kind}${entry.size === undefined ? '' : `, ${entry.size} B`})`,
    )
    .join('\n')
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
        const stored =
          call === undefined
            ? await image.read(scope, path)
            : await image.read(scope, path, {
                signal: call.signal,
                agent: call.agentId,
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
        const list = await rpc.request<ListResult>(
          scope.node,
          METHOD_FS_LIST,
          scopeParams(scope, path),
        )
        return textProduced(list as unknown as Json, renderEntries(list))
      }

      const page = await rpc.request<ReadPage>(scope.node, METHOD_FS_READ, {
        ...scopeParams(scope, path),
        ...(window.selector === undefined ? {} : { selector: window.selector }),
        ...(window.maxBytes === undefined ? {} : { max_bytes: window.maxBytes }),
      })
      observations.record(scope, path, page.version)
      return textProduced(page as unknown as Json, renderPage(page, path))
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

    async glob(scope, path, pattern) {
      const result = await rpc.request<{
        matches: readonly { path: string }[]
        truncated: boolean
      }>(scope.node, METHOD_SEARCH_GLOB, {
        ...scopeParams(scope, path),
        pattern,
        max_results: 2000,
      })
      return textProduced(
        result as unknown as Json,
        result.matches.map((match) => match.path).join('\n') || '(no matches)',
      )
    },

    async grep(scope, path, pattern, options: GrepOpts) {
      const result = await rpc.request<{
        matches: readonly { path: string; line: number; text: string }[]
        truncated: boolean
      }>(scope.node, METHOD_SEARCH_GREP, {
        ...scopeParams(scope, path),
        pattern,
        max_results: 2000,
        ...(options.mode === 'count' ? {} : {}),
      })
      const text =
        options.mode === 'count'
          ? `${result.matches.length} matches`
          : result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n')
      return textProduced(result as unknown as Json, text || '(no matches)')
    },
  }
}
