/**
 * The built-in documentation resource: `res://docs` and every embedded page.
 *
 * The Markdown bodies are compiled into the plugin, so this adapter answers
 * with no node online and never touches a filesystem. The address space is
 * deliberately exact: there is no extension mapping, directory traversal, or
 * runtime fallback, and the index at `res://docs` is the only discovery
 * mechanism.
 *
 * A `:selector` suffixes the window exactly like a node description's, because
 * the shared windowing layer owns selector grammar and line numbering for every
 * text resource. `offset` and `limit` stay the caller's own bounds; the adapter
 * never derives them from the suffix.
 */
import { fail } from '#src/errors'
import { DOCS_ROOT, documentAt, isDocsPath } from '#src/resources/docs/docs'
import type { DocsReadPlan, ReadResource, ReadTarget } from '#src/tools/read/types'
import { narrowText, windowText } from '#src/tools/read/window'

/** `res://docs` and its exact pages, served from the build-time document table. */
export const docsReadResource: ReadResource<DocsReadPlan> = {
  root: DOCS_ROOT,
  parse(target: ReadTarget): DocsReadPlan | undefined {
    if (!isDocsPath(target.base)) return undefined
    return {
      kind: 'docs',
      uri: target.base,
      selector: target.selector,
      offset: target.offset,
      limit: target.limit,
    }
  },
  read(plan: DocsReadPlan) {
    const source = documentAt(plan.uri)
    if (source === undefined) {
      fail(
        'path_invalid',
        `unknown built-in document ${JSON.stringify(plan.uri)}; read ${DOCS_ROOT} for available documents`,
      )
    }
    return windowText(plan, source, 'text/plain')
  },
  narrow(raw) {
    return narrowText(raw, 'text/plain')
  },
  selected(plan: DocsReadPlan): boolean {
    return plan.selector !== undefined
  },
}
