import { DOCUMENTS } from '#src/resources/docs/docs-content'

/** Root of the built-in, node-independent documentation namespace. */
export const DOCS_ROOT = 'res://docs'

/** Exact model-visible addresses, including both index spellings. */
export const DOCUMENT_URIS: readonly string[] = Object.freeze(Object.keys(DOCUMENTS))

/**
 * Return whether an address belongs to the documentation kind.
 *
 * The slash boundary matters: `res://docsify/...` is not a documentation path
 * and must continue through the ordinary invalid-path handling.
 */
export function isDocsPath(path: string): boolean {
  return path === DOCS_ROOT || path.startsWith(`${DOCS_ROOT}/`)
}

/**
 * Look up one exact built-in document address.
 *
 * There is deliberately no extension mapping, directory traversal, or runtime
 * filesystem fallback. The index at `res://docs` is the discovery mechanism.
 */
export function documentAt(path: string): string | undefined {
  if (!Object.hasOwn(DOCUMENTS, path)) return undefined
  return DOCUMENTS[path]
}
