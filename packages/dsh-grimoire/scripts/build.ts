/**
 * Emits the plugin's runtime JavaScript.
 *
 * esbuild transpiles each `src/**.ts` file on its own (`bundle: false`), so the
 * `src/<name>.ts` -> `lib/<name>.js` mapping that the package's `exports` and the
 * tests rely on is preserved, and every intra-package import keeps pointing at
 * its sibling module. The LSP preset table is the one JSON import, so it is bundled
 * separately and
 * inlined; every other module stays a one-file transpile. Declarations are not
 * this script's job; `tsc -p tsconfig.build.json` writes them.
 *
 * Node runs this file directly through its native type stripping, so everything
 * here stays erasable TypeScript.
 */
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type BuildOptions } from 'esbuild'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC_DIRECTORY = path.join(PACKAGE_ROOT, 'src')
const OUT_DIRECTORY = path.relative(PACKAGE_ROOT, path.join(PACKAGE_ROOT, 'lib'))

const TYPE_DECLARATION = /\.d\.ts$/

/** Runtime modules are the `.ts` files that are not declarations. */
function isRuntimeSource(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith('.ts') && !TYPE_DECLARATION.test(entry.name)
}

const sources = await readdir(SRC_DIRECTORY, { recursive: true, withFileTypes: true })

/**
 * The one module that must be bundled rather than transpiled alone.
 *
 * The LSP hints preset table is JSON imported with `with { type: 'json' }`. The
 * per-file pass keeps imports as written, so a JSON import would need the asset
 * next to the emitted module; bundling this single entry lets esbuild's JSON loader
 * inline the table, and the emitted plugin reads no data file at runtime.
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
