/**
 * Emits the plugin's runtime JavaScript.
 *
 * esbuild transpiles each `src/**.ts` file on its own (`bundle: false`), so the
 * `src/<name>.ts` -> `lib/<name>.js` mapping that the package's `exports` and the
 * tests rely on is preserved, and every intra-package import keeps pointing at
 * its sibling module. `unplugin-macros` runs in the same pass and replaces the
 * `with { type: 'macro' }` imports with the values the macros produced during
 * the build, which is how the `res://docs` Markdown ends up inline in
 * `lib/resources/docs/docs-content.js` instead of being read from disk at runtime.
 *
 * Macro modules are build-time only: they are not entry points, so no
 * `lib/**.macro.js` is emitted. Declarations are not this script's job;
 * `tsc -p tsconfig.build.json` writes them.
 *
 * Node runs this file directly through its native type stripping, so everything
 * here stays erasable TypeScript.
 */
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type BuildOptions } from 'esbuild'
import macros from 'unplugin-macros/esbuild'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC_DIRECTORY = path.join(PACKAGE_ROOT, 'src')
const OUT_DIRECTORY = path.relative(PACKAGE_ROOT, path.join(PACKAGE_ROOT, 'lib'))

/** Macro modules execute at build time and must never reach the runtime artifact. */
const MACRO_MODULE = /\.macro\.ts$/
const TYPE_DECLARATION = /\.d\.ts$/

/** Runtime modules are the `.ts` files that are neither macros nor declarations. */
function isRuntimeSource(entry: Dirent): boolean {
  return (
    entry.isFile() &&
    entry.name.endsWith('.ts') &&
    !MACRO_MODULE.test(entry.name) &&
    !TYPE_DECLARATION.test(entry.name)
  )
}

const sources = await readdir(SRC_DIRECTORY, { recursive: true, withFileTypes: true })

/**
 * The one module that must be bundled rather than transpiled alone.
 *
 * The LSP hints preset table is JSON imported with `with { type: 'json' }`. The
 * per-file pass keeps imports as written, so a JSON import would need the asset
 * next to the emitted module; bundling this single entry lets esbuild's JSON loader
 * inline the table, exactly like the Markdown macro does for `res://docs`, and the
 * emitted plugin reads no data file at runtime.
 */
const BUNDLED_SOURCE = path.join('src', 'lsp-hints', 'defaults-content.ts')

const entryPoints: string[] = sources
  .filter(isRuntimeSource)
  .map((entry) => path.relative(PACKAGE_ROOT, path.join(entry.parentPath, entry.name)))
  .filter((entry) => entry !== BUNDLED_SOURCE)
  .sort()

if (entryPoints.length === 0) {
  throw new Error(`No runtime sources found in ${SRC_DIRECTORY}`)
}

const options: BuildOptions = {
  absWorkingDir: PACKAGE_ROOT,
  entryPoints,
  outdir: OUT_DIRECTORY,
  outbase: path.relative(PACKAGE_ROOT, SRC_DIRECTORY),
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'es2023',
  charset: 'utf8',
  sourcemap: true,
  logLevel: 'info',
  plugins: [macros()],
}

await build(options)

// The bundled data module keeps its `src/...` path under `lib/`, so its importers
// see the same layout the per-file pass produces.
await build({
  ...options,
  entryPoints: [BUNDLED_SOURCE],
  outfile: path.join(OUT_DIRECTORY, 'lsp-hints', 'defaults-content.js'),
  outdir: undefined,
  outbase: undefined,
  bundle: true,
})
