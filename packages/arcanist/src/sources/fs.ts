import { CoreError, type Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type { RpcPort } from '#arcanist/ports/types'
import { textOutcome } from '#arcanist/render/text'
import type { EditOp, FsSource, GrepOpts } from '#arcanist/sources/types'
import type { ToolOutcome } from '#arcanist/tools/outcome'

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

interface ReadLine {
  readonly number: number
  readonly text: string
}

interface ReadResult {
  readonly path: string
  readonly offset: number
  readonly lines: readonly ReadLine[]
  readonly totalLines: number
  readonly version: string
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

function renderLines(result: ReadResult): string {
  return result.lines.map((line) => `${line.number}: ${line.text}`).join('\n')
}

function renderEntries(result: ListResult): string {
  return result.entries
    .map(
      (entry) =>
        `${entry.name} (${entry.kind}${entry.size === undefined ? '' : `, ${entry.size} B`})`,
    )
    .join('\n')
}

/** Files on a node, over the field-based RPC. */
export function fsSource(rpc: RpcPort): FsSource {
  return {
    async read(scope, path, window: Window): Promise<ToolOutcome> {
      if (window.mode === 'img') {
        throw new CoreError('upstream_error', 'image reads require the streaming image port')
      }

      const stat = await rpc.request<StatResult>(scope.node, 'fs.stat', scopeParams(scope, path))
      if (stat.kind === 'directory') {
        const list = await rpc.request<ListResult>(scope.node, 'fs.list', scopeParams(scope, path))
        return textOutcome(list as unknown as Json, renderEntries(list))
      }

      const result = await rpc.request<ReadResult>(scope.node, 'fs.read', {
        ...scopeParams(scope, path),
        offset: window.offset,
        limit: window.limit,
      })
      return textOutcome(result as unknown as Json, renderLines(result))
    },

    async write(scope, path, content) {
      const result = await rpc.request<WriteResult>(scope.node, 'fs.write', {
        ...scopeParams(scope, path),
        content,
      })
      return textOutcome(result as unknown as Json, `wrote ${result.path}`)
    },

    async edit(scope, path, op: EditOp) {
      const result = await rpc.request<WriteResult & { readonly replacements: number }>(
        scope.node,
        'fs.edit',
        {
          ...scopeParams(scope, path),
          old_string: op.oldString,
          new_string: op.newString,
          replace_all: op.replaceAll,
        },
      )
      return textOutcome(
        result as unknown as Json,
        `edited ${result.path} (${result.replacements} replacements)`,
      )
    },

    async delete(scope, path, recursive) {
      const result = await rpc.request<{ path: string; count: number }>(scope.node, 'fs.delete', {
        ...scopeParams(scope, path),
        recursive,
      })
      return textOutcome(result, `deleted ${result.count} entries under ${result.path}`)
    },

    async glob(scope, path, pattern) {
      const result = await rpc.request<{
        matches: readonly { path: string }[]
        truncated: boolean
      }>(scope.node, 'search.glob', { ...scopeParams(scope, path), pattern, max_results: 2000 })
      return textOutcome(
        result as unknown as Json,
        result.matches.map((match) => match.path).join('\n') || '(no matches)',
      )
    },

    async grep(scope, path, pattern, options: GrepOpts) {
      const result = await rpc.request<{
        matches: readonly { path: string; line: number; text: string }[]
        truncated: boolean
      }>(scope.node, 'search.grep', {
        ...scopeParams(scope, path),
        pattern,
        max_results: 2000,
        ...(options.mode === 'count' ? {} : {}),
      })
      const text =
        options.mode === 'count'
          ? `${result.matches.length} matches`
          : result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n')
      return textOutcome(result as unknown as Json, text || '(no matches)')
    },
  }
}
