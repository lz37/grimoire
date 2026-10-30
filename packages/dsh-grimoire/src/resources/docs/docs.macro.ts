/**
 * Build-time source of the plugin's built-in documentation.
 *
 * `res://docs` is served by the plugin itself, so the Markdown bodies are
 * inlined into the emitted JavaScript at build time instead of being read from
 * disk at runtime. This module only ever runs inside the esbuild
 * `unplugin-macros` plugin: it is not an entry point, `lib/resources/docs/docs.macro.js` is
 * never emitted, and the runtime module reaches it exclusively through an
 * import attribute:
 *
 *     import { loadDocuments } from './docs.macro.ts' with { type: 'macro' }
 *
 * The document set is discovered, not listed: every `docs/**.md` file under the
 * repository root becomes `res://docs/<path-without-.md>`, and the root
 * `docs/index.md` is additionally served at `res://docs` itself. Adding a page
 * therefore needs no TypeScript change, and the keys stay deterministic because
 * both the walk and the emitted object are ordered.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The repository's `docs/` directory, resolved from this file's own location. */
const DEFAULT_ROOT = fileURLToPath(new URL('../../../../../docs/', import.meta.url))

const MARKDOWN_SUFFIX = '.md'
const DOCS_URI_PREFIX = 'res://docs'

/**
 * Reads every Markdown document below `root` and indexes it by resource URI.
 *
 * @param root - Directory to discover documents in. Production calls the macro
 * with no argument, which reads the repository's own `docs/`; a literal path is
 * only passed by tests that point the macro at a temporary directory.
 */
export function loadDocuments(root: string = DEFAULT_ROOT): Readonly<Record<string, string>> {
  if (!isDirectory(root)) {
    throw new Error(`res://docs root is not a directory: ${root}`)
  }
  const documents: Record<string, string> = {}
  for (const relative of discoverMarkdown(root)) {
    const name = relative.slice(0, -MARKDOWN_SUFFIX.length)
    const body = readFileSync(path.join(root, relative), 'utf8')
    documents[`${DOCS_URI_PREFIX}/${name}`] = body
    if (name === 'index') documents[DOCS_URI_PREFIX] = body
  }
  return documents
}

/**
 * Lists every Markdown file below `root` as a `/`-separated relative path, in a
 * deterministic order that does not depend on the host's directory ordering or
 * locale.
 */
function discoverMarkdown(root: string): string[] {
  const found: string[] = []

  const walk = (directory: string, prefix: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true })
    entries.sort((left, right) => compareNames(left.name, right.name))
    for (const entry of entries) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(absolute, name)
      else if (entry.isFile() && entry.name.endsWith(MARKDOWN_SUFFIX)) found.push(name)
    }
  }

  walk(root, '')
  return found.sort(compareNames)
}

/**
 * Reports whether `root` is a readable directory, naming it when the build is
 * missing its documentation tree instead of leaking a bare `ENOENT`.
 */
function isDirectory(root: string): boolean {
  try {
    return statSync(root).isDirectory()
  } catch (cause) {
    throw new Error(`res://docs cannot read the document root ${root}`, { cause })
  }
}

/** Code-unit ordering: identical on every platform and independent of locale. */
function compareNames(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
