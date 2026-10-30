/**
 * The plugin's built-in documentation, keyed by the exact URI `read` accepts.
 *
 * The Markdown bodies are inlined at build time and this module performs no
 * filesystem access at runtime, so `res://docs` answers with no node online and
 * without producing an `fs/observed` event. The keys come from the repository's
 * `docs/**.md` tree; the `res://docs` namespace is virtual and never maps onto a
 * node path.
 */
import { loadDocuments } from './docs.macro.ts' with { type: 'macro' }

/** Every served document, keyed by resource URI. */
export const DOCUMENTS: Readonly<Record<string, string>> = loadDocuments()
